import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, "..");
const publicDir = path.join(projectRoot, "public");
const configDir = path.join(projectRoot, "config");
const localConfigPath = path.join(configDir, "team.local.json");
const defaultConfigPath = path.join(configDir, "team.json");
const snapshotPath = path.join(projectRoot, ".cache", "board-snapshot.json");
const port = Number(process.env.PORT || 4318);
const PROJECT_META_TTL_MS = 12 * 60 * 60 * 1000;
const FAILURE_RETRY_MS = 60 * 1000;
const GRAPHQL_BACKOFF_BUFFER_MS = 5 * 1000;

const GRAPHQL_QUERY = `
query($org: String!, $number: Int!, $cursor: String) {
  organization(login: $org) {
    projectV2(number: $number) {
      id
      title
      url
      items(first: 100, after: $cursor) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          id
          databaseId
          content {
            __typename
            ... on Issue {
              number
              title
              url
              state
              repository {
                nameWithOwner
              }
              assignees(first: 10) {
                nodes {
                  login
                  name
                  avatarUrl
                }
              }
              labels(first: 30) {
                nodes {
                  name
                  color
                }
              }
            }
            ... on PullRequest {
              number
              title
              url
              state
              isDraft
              repository {
                nameWithOwner
              }
              assignees(first: 10) {
                nodes {
                  login
                  name
                  avatarUrl
                }
              }
              labels(first: 30) {
                nodes {
                  name
                  color
                }
              }
            }
            ... on DraftIssue {
              title
              body
            }
          }
          fieldValues(first: 20) {
            nodes {
              __typename
              ... on ProjectV2ItemFieldSingleSelectValue {
                field {
                  ... on ProjectV2SingleSelectField {
                    name
                  }
                }
                name
              }
              ... on ProjectV2ItemFieldUserValue {
                field {
                  ... on ProjectV2FieldCommon {
                    name
                  }
                }
                users(first: 10) {
                  nodes {
                    login
                    name
                    avatarUrl
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}
`;

const PROJECT_META_QUERY = `
query($org: String!, $number: Int!) {
  organization(login: $org) {
    projectV2(number: $number) {
      id
      title
      url
      fields(first: 50) {
        nodes {
          __typename
          ... on ProjectV2SingleSelectField {
            id
            name
            options {
              id
              name
            }
          }
        }
      }
    }
  }
}
`;

const UPDATE_PROJECT_STATUS_MUTATION = `
mutation($projectId: ID!, $itemId: ID!, $fieldId: ID!, $singleSelectOptionId: String!) {
  updateProjectV2ItemFieldValue(
    input: {
      projectId: $projectId
      itemId: $itemId
      fieldId: $fieldId
      value: { singleSelectOptionId: $singleSelectOptionId }
    }
  ) {
    projectV2Item {
      id
    }
  }
}
`;

const CLEAR_PROJECT_STATUS_MUTATION = `
mutation($projectId: ID!, $itemId: ID!, $fieldId: ID!) {
  clearProjectV2ItemFieldValue(
    input: {
      projectId: $projectId
      itemId: $itemId
      fieldId: $fieldId
    }
  ) {
    projectV2Item {
      id
    }
  }
}
`;

const staticMimeTypes = new Map([
  [".css", "text/css; charset=utf-8"],
  [".html", "text/html; charset=utf-8"],
  [".js", "application/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
]);

let cache = {
  backoffUntil: 0,
  data: null,
  expiresAt: 0,
  inFlight: null,
};

let projectMetaCache = {
  data: null,
  expiresAt: 0,
  inFlight: null,
};

function json(response, statusCode, payload) {
  response.writeHead(statusCode, {
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify(payload, null, 2));
}

function text(response, statusCode, body, contentType = "text/plain; charset=utf-8") {
  response.writeHead(statusCode, {
    "Cache-Control": "no-store",
    "Content-Type": contentType,
  });
  response.end(body);
}

async function runGhJson(args) {
  const stdout = await runGh(args);
  return JSON.parse(stdout);
}

async function runGh(args, input = null) {
  return await new Promise((resolve, reject) => {
    const child = spawn("gh", args, {
      cwd: projectRoot,
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let out = "";
    let err = "";

    if (input !== null && input !== undefined) {
      child.stdin.end(input);
    } else {
      child.stdin.end();
    }

    child.stdout.on("data", (chunk) => {
      out += chunk.toString();
    });

    child.stderr.on("data", (chunk) => {
      err += chunk.toString();
    });

    child.on("error", (error) => {
      reject(error);
    });

    child.on("close", (code) => {
      if (code === 0) {
        resolve(out);
        return;
      }

      reject(new Error(err.trim() || `gh exited with code ${code}`));
    });
  });
}

async function writeSnapshot(data) {
  try {
    await mkdir(path.dirname(snapshotPath), { recursive: true });
    await writeFile(snapshotPath, JSON.stringify(data, null, 2));
  } catch (error) {
    console.warn(`Unable to write board snapshot: ${error.message}`);
  }
}

async function readSnapshot() {
  try {
    return JSON.parse(await readFile(snapshotPath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }

    console.warn(`Unable to read board snapshot: ${error.message}`);
    return null;
  }
}

function formatDateTime(value) {
  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return "the next GitHub reset window";
  }

  return new Intl.DateTimeFormat(undefined, {
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    month: "short",
    second: "2-digit",
    timeZoneName: "short",
    year: "numeric",
  }).format(date);
}

function isGraphqlRateLimitError(error) {
  const message = String(error?.message || "");
  return /rate limit/i.test(message) && (/graphql/i.test(message) || /user ID/i.test(message));
}

async function getGraphqlRateLimit() {
  try {
    const payload = await runGhJson(["api", "rate_limit"]);
    return payload?.resources?.graphql || null;
  } catch (error) {
    console.warn(`Unable to read GitHub rate limits: ${error.message}`);
    return null;
  }
}

function buildWarningMessage(baseWarning, detail) {
  return `${baseWarning ? `${baseWarning} ` : ""}${detail}`.trim();
}

function clampRefreshSeconds(value) {
  if (!Number.isFinite(value)) {
    return 60;
  }

  return Math.min(Math.max(Math.round(value), 15), 900);
}

function httpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

async function readJsonBody(request) {
  let body = "";

  for await (const chunk of request) {
    body += chunk.toString();

    if (body.length > 1_000_000) {
      throw httpError(413, "Request body is too large.");
    }
  }

  if (!body.trim()) {
    return {};
  }

  try {
    return JSON.parse(body);
  } catch (error) {
    throw httpError(400, "Request body must be valid JSON.");
  }
}

async function loadConfig() {
  let raw = null;

  try {
    raw = JSON.parse(await readFile(localConfigPath, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
  }

  if (!raw) {
    raw = JSON.parse(await readFile(defaultConfigPath, "utf8"));
  }

  if (!raw?.project?.owner || !raw?.project?.number || !raw?.project?.view) {
    throw new Error(
      "config/team.json (or config/team.local.json) must define project.owner, project.number, and project.view.",
    );
  }

  const columns = Array.isArray(raw.columns)
    ? raw.columns
        .map((column) => ({
          login: String(column?.login || "").trim(),
          title: String(column?.title || "").trim(),
        }))
        .filter((column) => column.login && column.title)
    : [];

  return {
    project: {
      owner: String(raw.project.owner).trim(),
      number: Number(raw.project.number),
      view: Number(raw.project.view),
      title: String(raw.project.title || "").trim() || "Owners Board",
    },
    refreshSeconds: clampRefreshSeconds(Number(raw.refreshSeconds)),
    othersTitle: String(raw.othersTitle || "").trim() || "Others",
    columns,
  };
}

async function fetchProjectMeta(project, forceRefresh = false) {
  const now = Date.now();

  if (!forceRefresh && projectMetaCache.data && projectMetaCache.expiresAt > now) {
    return projectMetaCache.data;
  }

  if (!forceRefresh && projectMetaCache.inFlight) {
    return projectMetaCache.inFlight;
  }

  const request = runGhJson([
    "api",
    "graphql",
    "-f",
    `query=${PROJECT_META_QUERY}`,
    "-F",
    `org=${project.owner}`,
    "-F",
    `number=${project.number}`,
  ])
    .then((projectData) => {
      const projectNode = projectData?.data?.organization?.projectV2;
      const statusField = projectNode?.fields?.nodes?.find(
        (field) => field?.__typename === "ProjectV2SingleSelectField" && field.name === "Status",
      );

      if (!projectNode?.id) {
        throw new Error(`GitHub project ${project.owner}/${project.number} metadata was not returned by gh.`);
      }

      const meta = {
        projectId: projectNode.id,
        projectTitle: projectNode.title || project.title,
        projectUrl: buildProjectViewUrl(project, projectNode.url),
        statusFieldId: statusField?.id || null,
        statusOptions: Array.isArray(statusField?.options)
          ? statusField.options.map((option) => ({
              id: option.id,
              name: option.name,
            }))
          : [],
      };

      projectMetaCache = {
        data: meta,
        expiresAt: now + PROJECT_META_TTL_MS,
        inFlight: null,
      };

      return meta;
    })
    .finally(() => {
      projectMetaCache.inFlight = null;
    });

  projectMetaCache.inFlight = request;
  return request;
}

function invalidateCaches(includeMeta = false) {
  cache = {
    backoffUntil: 0,
    data: null,
    expiresAt: 0,
    inFlight: null,
  };

  if (includeMeta) {
    projectMetaCache = {
      data: null,
      expiresAt: 0,
      inFlight: null,
    };
  }
}

async function fetchProjectItems(project) {
  const items = [];
  let cursor = null;
  let projectTitle = project.title;
  let projectUrl = buildProjectViewUrl(project);

  while (true) {
    const args = [
      "api",
      "graphql",
      "-f",
      `query=${GRAPHQL_QUERY}`,
      "-F",
      `org=${project.owner}`,
      "-F",
      `number=${project.number}`,
    ];

    if (cursor) {
      args.push("-F", `cursor=${cursor}`);
    }

    const page = await runGhJson(args);
    const projectData = page?.data?.organization?.projectV2;

    if (!projectData) {
      throw new Error(`GitHub project ${project.owner}/${project.number} was not returned by gh.`);
    }

    projectTitle = projectData.title || projectTitle;
    projectUrl = buildProjectViewUrl(project, projectData.url);

    const connection = projectData.items;
    items.push(...(connection?.nodes || []));

    if (!connection?.pageInfo?.hasNextPage) {
      break;
    }

    cursor = connection.pageInfo.endCursor;
  }

  return {
    projectTitle,
    projectUrl,
    items,
  };
}

function buildProjectViewUrl(project, baseProjectUrl = null) {
  const baseUrl = baseProjectUrl || `https://github.com/orgs/${project.owner}/projects/${project.number}`;
  return `${baseUrl}/views/${project.view}`;
}

function getFieldValue(item, typename, fieldName) {
  return item.fieldValues?.nodes?.find(
    (node) => node?.__typename === typename && node?.field?.name === fieldName,
  );
}

function getStatusBucket(status) {
  if (status === "In progress") {
    return "in-progress";
  }

  if (status === "In review") {
    return "in-review";
  }

  if (status === "Done") {
    return "done";
  }

  return "other";
}

function normalizeItem(node, context) {
  const { projectViewUrl, statusOrder, columnOrder } = context;
  const content = node.content;
  const contentType = content?.__typename || "DraftIssue";
  const status = getFieldValue(node, "ProjectV2ItemFieldSingleSelectValue", "Status")?.name || "No status";
  const fieldAssignees =
    getFieldValue(node, "ProjectV2ItemFieldUserValue", "Assignees")?.users?.nodes?.map(normalizeUser) || [];
  const assignees =
    fieldAssignees.length > 0
      ? fieldAssignees
      : (content?.assignees?.nodes || []).map(normalizeUser);
  const labels = (content?.labels?.nodes || []).map((label) => ({
    name: label.name,
    color: label.color,
  }));
  const repository = content?.repository?.nameWithOwner || null;
  const repositoryShort = repository ? repository.split("/")[1] : "Draft";
  const number = typeof content?.number === "number" ? content.number : null;
  const title = String(content?.title || "Untitled draft");
  const sourceUrl = content?.url || null;
  const matchedColumnIds = [
    ...new Set(
      assignees
        .map((assignee) => assignee.login.toLowerCase())
        .filter((login) => columnOrder.has(login)),
    ),
  ];
  const boardUrl = buildItemUrl({
    projectViewUrl,
    databaseId: node.databaseId,
    repository,
    number,
  });

  return {
    id: node.id,
    databaseId: node.databaseId,
    boardUrl,
    labels,
    assignees,
    matchedColumnIds,
    number,
    repository,
    repositoryShort,
    sourceUrl,
    status,
    statusBucket: getStatusBucket(status),
    statusIndex: statusOrder.get(status) ?? Number.MAX_SAFE_INTEGER,
    title,
    type: contentType,
  };
}

function normalizeUser(user) {
  return {
    avatarUrl: user.avatarUrl,
    login: user.login,
    name: user.name || user.login,
  };
}

function buildItemUrl({ projectViewUrl, databaseId, repository, number }) {
  if (!databaseId) {
    return projectViewUrl;
  }

  const url = new URL(projectViewUrl);
  url.searchParams.set("pane", "issue");
  url.searchParams.set("itemId", String(databaseId));

  if (repository && typeof number === "number") {
    const [owner, repo] = repository.split("/");
    url.searchParams.set("issue", `${owner}|${repo}|${number}`);
  }

  return url.toString();
}

function compareItems(left, right) {
  const bucketRank = {
    "in-progress": 0,
    "in-review": 1,
    other: 2,
    done: 3,
  };

  const leftBucket = bucketRank[left.statusBucket] ?? 2;
  const rightBucket = bucketRank[right.statusBucket] ?? 2;

  if (leftBucket !== rightBucket) {
    return leftBucket - rightBucket;
  }

  if (leftBucket === 2 && left.statusIndex !== right.statusIndex) {
    return left.statusIndex - right.statusIndex;
  }

  if (left.repository !== right.repository) {
    return (left.repository || "").localeCompare(right.repository || "");
  }

  if (left.number !== right.number) {
    return (left.number || 0) - (right.number || 0);
  }

  return left.title.localeCompare(right.title);
}

function normalizeStatusKey(status) {
  return String(status || "")
    .trim()
    .toLowerCase();
}

function findStatusOption(meta, status) {
  return meta.statusOptions.find((option) => normalizeStatusKey(option.name) === normalizeStatusKey(status));
}

function getColumnById(columns, columnId) {
  return columns.find((column) => column.login.toLowerCase() === columnId);
}

function getMappedTeamAssigneeLogins(assignees, columnLogins) {
  return assignees
    .map((assignee) => String(assignee?.login || "").trim())
    .filter((login) => login && columnLogins.has(login.toLowerCase()));
}

async function updateProjectItemStatus({ itemId, meta, targetStatus }) {
  if (!meta.statusFieldId) {
    throw new Error("The project Status field could not be found.");
  }

  if (normalizeStatusKey(targetStatus) === "no status") {
    await runGhJson([
      "api",
      "graphql",
      "-f",
      `query=${CLEAR_PROJECT_STATUS_MUTATION}`,
      "-F",
      `projectId=${meta.projectId}`,
      "-F",
      `itemId=${itemId}`,
      "-F",
      `fieldId=${meta.statusFieldId}`,
    ]);
    return;
  }

  const option = findStatusOption(meta, targetStatus);

  if (!option) {
    throw new Error(`Status "${targetStatus}" is not a valid project status.`);
  }

  await runGhJson([
    "api",
    "graphql",
    "-f",
    `query=${UPDATE_PROJECT_STATUS_MUTATION}`,
    "-F",
    `projectId=${meta.projectId}`,
    "-F",
    `itemId=${itemId}`,
    "-F",
    `fieldId=${meta.statusFieldId}`,
    "-F",
    `singleSelectOptionId=${option.id}`,
  ]);
}

async function addIssueAssignees({ owner, repo, issueNumber, assignees }) {
  if (assignees.length === 0) {
    return;
  }

  const args = [
    "api",
    `repos/${owner}/${repo}/issues/${issueNumber}/assignees`,
    "-X",
    "POST",
  ];

  for (const assignee of assignees) {
    args.push("-f", `assignees[]=${assignee}`);
  }

  await runGhJson(args);
}

async function removeIssueAssignees({ owner, repo, issueNumber, assignees }) {
  if (assignees.length === 0) {
    return;
  }

  const args = [
    "api",
    `repos/${owner}/${repo}/issues/${issueNumber}/assignees`,
    "-X",
    "DELETE",
  ];

  for (const assignee of assignees) {
    args.push("-f", `assignees[]=${assignee}`);
  }

  await runGhJson(args);
}

async function reassignItemOwner({ config, item, targetColumnId }) {
  const targetColumn = getColumnById(config.columns, targetColumnId);

  if (!targetColumn) {
    throw new Error("The target owner column is not configured.");
  }

  if (item.type === "DraftIssue" || !item.repository || !Number.isFinite(item.number)) {
    throw new Error("Only issues and pull requests can be reassigned between owner columns.");
  }

  const [owner, repo] = item.repository.split("/");
  const configuredLogins = new Set(config.columns.map((column) => column.login.toLowerCase()));
  const currentAssignees = Array.isArray(item.assignees) ? item.assignees : [];
  const mappedTeamAssignees = getMappedTeamAssigneeLogins(currentAssignees, configuredLogins);
  const targetLogin = targetColumn.login;
  const hasTargetAssignee = currentAssignees.some(
    (assignee) => String(assignee?.login || "").toLowerCase() === targetLogin.toLowerCase(),
  );
  const assigneesToRemove = [...new Set(mappedTeamAssignees.filter((login) => login.toLowerCase() !== targetLogin.toLowerCase()))];
  const assigneesToAdd = hasTargetAssignee ? [] : [targetLogin];

  await addIssueAssignees({
    assignees: assigneesToAdd,
    issueNumber: item.number,
    owner,
    repo,
  });
  await removeIssueAssignees({
    assignees: assigneesToRemove,
    issueNumber: item.number,
    owner,
    repo,
  });
}

async function moveProjectItem(body) {
  const config = await loadConfig();
  const itemId = String(body?.itemId || "").trim();
  const targetColumnId = String(body?.targetColumnId || "").trim().toLowerCase();
  const targetStatus = String(body?.targetStatus || "").trim();
  const currentColumnId = String(body?.currentColumnId || "").trim().toLowerCase();
  const currentStatus = String(body?.currentStatus || "").trim() || "No status";

  if (!itemId) {
    throw httpError(400, "A project item id is required.");
  }

  if (!targetStatus) {
    throw httpError(400, "A target status is required.");
  }

  if (!targetColumnId || targetColumnId === "others") {
    throw httpError(400, "Dropping into Others is not allowed.");
  }

  if (!getColumnById(config.columns, targetColumnId)) {
    throw httpError(400, "The target owner column is not configured.");
  }

  const needsOwnerChange = targetColumnId !== currentColumnId;
  const needsStatusChange = normalizeStatusKey(targetStatus) !== normalizeStatusKey(currentStatus);

  if (!needsOwnerChange && !needsStatusChange) {
    return {
      message: "Item already matches that section.",
      noop: true,
    };
  }

  const meta = needsStatusChange ? await fetchProjectMeta(config.project) : null;

  const item = {
    assignees: Array.isArray(body?.assignees) ? body.assignees : [],
    number: typeof body?.number === "number" ? body.number : Number(body?.number),
    repository: body?.repository ? String(body.repository) : null,
    type: String(body?.itemType || "DraftIssue"),
  };

  let ownerError = null;
  let statusError = null;
  let changed = false;

  if (needsOwnerChange) {
    try {
      await reassignItemOwner({
        config,
        item,
        targetColumnId,
      });
      changed = true;
    } catch (error) {
      ownerError = error;
    }
  }

  if (needsStatusChange) {
    try {
      await updateProjectItemStatus({
        itemId,
        meta,
        targetStatus,
      });
      changed = true;
    } catch (error) {
      statusError = error;
    }
  }

  if (changed) {
    invalidateCaches();
  }

  if (ownerError && statusError) {
    throw httpError(500, `Unable to update owner or status. Owner: ${ownerError.message} Status: ${statusError.message}`);
  }

  if (ownerError) {
    return {
      message: `Status updated, but owner could not be changed: ${ownerError.message}`,
      warning: `Status updated, but owner could not be changed: ${ownerError.message}`,
    };
  }

  if (statusError) {
    return {
      message: `Owner updated, but status could not be changed: ${statusError.message}`,
      warning: `Owner updated, but status could not be changed: ${statusError.message}`,
    };
  }

  return {
    message: "Item updated.",
  };
}

async function buildBoardData() {
  const config = await loadConfig();
  const [projectMeta, projectData] = await Promise.all([
    fetchProjectMeta(config.project),
    fetchProjectItems(config.project),
  ]);
  const statusNames = projectMeta.statusOptions.map((option) => option.name);

  const statusOrder = new Map(statusNames.map((name, index) => [name, index]));
  const columnOrder = new Map(config.columns.map((column, index) => [column.login.toLowerCase(), index]));
  const columns = config.columns.map((column) => ({
    id: column.login.toLowerCase(),
    login: column.login,
    title: column.title,
    items: [],
  }));
  const othersColumn = {
    id: "others",
    login: null,
    title: config.othersTitle,
    items: [],
  };

  for (const rawItem of projectData.items) {
    const item = normalizeItem(rawItem, {
      columnOrder,
      projectViewUrl: projectData.projectUrl,
      statusOrder,
    });
    const targetColumnIds = item.matchedColumnIds.length > 0 ? item.matchedColumnIds : ["others"];

    for (const columnId of targetColumnIds) {
      const targetColumn = columns.find((column) => column.id === columnId) || othersColumn;

      targetColumn.items.push({
        ...item,
        columnId,
        instanceId: `${item.id}:${columnId}`,
      });
    }
  }

  const allColumns = [...columns, othersColumn].map((column) => ({
    ...column,
    items: column.items.sort(compareItems),
  }));

  const warning =
    config.columns.length === 0
      ? "No team columns are configured in config/team.json, so everything is currently grouped under Others."
      : null;

  return {
    columns: allColumns,
    fetchedAt: new Date().toISOString(),
    project: {
      number: config.project.number,
      owner: config.project.owner,
      title: projectData.projectTitle || projectMeta.projectTitle || config.project.title,
      view: config.project.view,
      viewUrl: projectData.projectUrl || projectMeta.projectUrl,
    },
    refreshSeconds: config.refreshSeconds,
    statusNames,
    stale: false,
    warning,
  };
}

async function getBoardData(forceRefresh = false) {
  const now = Date.now();

  if (cache.data && cache.backoffUntil > now) {
    return cache.data;
  }

  if (!forceRefresh && cache.data && cache.expiresAt > now) {
    return cache.data;
  }

  if (!forceRefresh && cache.inFlight) {
    return cache.inFlight;
  }

  const request = buildBoardData()
    .then(async (data) => {
      await writeSnapshot(data);
      cache = {
        backoffUntil: 0,
        data,
        expiresAt: now + data.refreshSeconds * 1000,
        inFlight: null,
      };
      return data;
    })
    .catch(async (error) => {
      const fallback =
        (cache.data && !cache.data.stale ? cache.data : null) || (await readSnapshot()) || cache.data;

      if (!fallback) {
        throw error;
      }

      let expiresAt = now + Math.max((fallback.refreshSeconds || 60) * 1000, FAILURE_RETRY_MS);
      let backoffUntil = 0;
      let detail = `Showing the last successful snapshot because refresh failed: ${error.message}`;

      if (isGraphqlRateLimitError(error)) {
        const graphqlRateLimit = await getGraphqlRateLimit();
        const resetAt = Number(graphqlRateLimit?.reset) * 1000;

        if (Number.isFinite(resetAt) && resetAt > now) {
          backoffUntil = resetAt + GRAPHQL_BACKOFF_BUFFER_MS;
          expiresAt = backoffUntil;
          detail = `Showing the last successful snapshot because GitHub GraphQL rate limit is exhausted until ${formatDateTime(backoffUntil)}. Live refresh is paused until then.`;
        } else {
          expiresAt = now + 5 * 60 * 1000;
          detail = "Showing the last successful snapshot because GitHub GraphQL rate limit is exhausted. Live refresh will resume after the next reset.";
        }
      }

      const staleData = {
        ...fallback,
        stale: true,
        warning: buildWarningMessage(fallback.stale ? null : fallback.warning, detail),
      };

      cache = {
        backoffUntil,
        data: staleData,
        expiresAt,
        inFlight: null,
      };

      return staleData;
    })
    .finally(() => {
      cache.inFlight = null;
    });

  cache.inFlight = request;
  return request;
}

async function serveStaticFile(requestPath, response) {
  const cleanPath = requestPath === "/" ? "/index.html" : requestPath;
  const filePath = path.join(publicDir, cleanPath);

  if (!filePath.startsWith(publicDir)) {
    text(response, 403, "Forbidden");
    return;
  }

  try {
    const body = await readFile(filePath);
    const extension = path.extname(filePath);
    text(response, 200, body, staticMimeTypes.get(extension) || "application/octet-stream");
  } catch (error) {
    if (error.code === "ENOENT") {
      text(response, 404, "Not found");
      return;
    }

    text(response, 500, error.message);
  }
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);

  if (url.pathname === "/api/board") {
    try {
      const forceRefresh = url.searchParams.get("refresh") === "1";
      const payload = await getBoardData(forceRefresh);
      json(response, 200, payload);
    } catch (error) {
      json(response, 500, {
        error: error.message,
      });
    }

    return;
  }

  if (url.pathname === "/api/move") {
    if (request.method !== "POST") {
      text(response, 405, "Method not allowed");
      return;
    }

    try {
      const body = await readJsonBody(request);
      const payload = await moveProjectItem(body);
      json(response, 200, payload);
    } catch (error) {
      json(response, error.statusCode || 500, {
        error: error.message,
      });
    }

    return;
  }

  await serveStaticFile(url.pathname, response);
});

server.listen(port, () => {
  console.log(`Owners board listening on http://localhost:${port}`);
});

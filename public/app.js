const SECTION_ORDER = [
  { id: "in-progress", title: "In progress", className: "status-section--in-progress", statuses: ["In progress"] },
  { id: "in-review", title: "In review", className: "status-section--in-review", statuses: ["In review"] },
  { id: "focus", title: "Focus", className: "status-section--focus", statuses: ["Focus"] },
  { id: "backlog", title: "Backlog", className: "status-section--backlog", statuses: ["Backlog"] },
  { id: "no-status", title: "No status", className: "status-section--no-status", statuses: ["No status"] },
  { id: "done", title: "Done", className: "status-section--done", statuses: ["Done"] },
];

const board = document.querySelector("#board");
const banner = document.querySelector("#banner");
const boardMeta = document.querySelector("#board-meta");
const boardTitle = document.querySelector("#board-title");
const refreshButton = document.querySelector("#refresh-button");
const refreshButtonLabel =
  refreshButton?.querySelector("[data-component='text']") || refreshButton;
const githubBoardLink = document.querySelector("#github-board-link");

let refreshTimeout = null;
let latestRequestId = 0;
let currentBoardData = null;
let sectionSyncFrame = 0;
let boardLoading = false;
let pendingMoveCount = 0;
let dragState = null;
let suppressClickUntil = 0;
let serverBannerState = {
  isError: false,
  message: "",
};
let transientBannerState = null;
let transientBannerTimer = 0;
const knownSectionByStatus = new Map(
  SECTION_ORDER.flatMap((section) =>
    section.statuses.map((status) => [normalizeStatusKey(status), section]),
  ),
);

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function normalizeStatusKey(status) {
  return String(status || "")
    .trim()
    .toLowerCase();
}

function formatTimestamp(value) {
  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return "unknown time";
  }

  return new Intl.DateTimeFormat(undefined, {
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    month: "short",
    year: "numeric",
  }).format(date);
}

function renderRefreshButtonState() {
  if (!refreshButton) {
    return;
  }

  refreshButton.disabled = boardLoading || pendingMoveCount > 0;
  refreshButton.dataset.loading = String(boardLoading);

  if (refreshButtonLabel) {
    if (boardLoading) {
      refreshButtonLabel.textContent = currentBoardData ? "Refreshing..." : "Loading...";
      return;
    }

    refreshButtonLabel.textContent = pendingMoveCount > 0 ? "Saving..." : "Refresh";
  }
}

function setBoardLoading(isLoading) {
  boardLoading = isLoading;
  renderRefreshButtonState();
}

function refreshBannerState() {
  const messages = [serverBannerState.message, transientBannerState?.message]
    .filter(Boolean)
    .join(" ");
  const isError = Boolean(serverBannerState.isError || transientBannerState?.isError);

  if (!messages) {
    banner.hidden = true;
    banner.textContent = "";
    banner.classList.remove("banner-stale");
    return;
  }

  banner.hidden = false;
  banner.textContent = messages;
  banner.classList.toggle("banner-stale", isError);
}

function setServerBanner(message, isError = false) {
  serverBannerState = {
    isError,
    message: String(message || "").trim(),
  };
  refreshBannerState();
}

function setTransientBanner(message, isError = false, timeoutMs = isError ? 9000 : 3500) {
  window.clearTimeout(transientBannerTimer);

  transientBannerState = message
    ? {
        isError,
        message: String(message).trim(),
      }
    : null;

  refreshBannerState();

  if (transientBannerState && timeoutMs > 0) {
    transientBannerTimer = window.setTimeout(() => {
      transientBannerState = null;
      refreshBannerState();
    }, timeoutMs);
  }
}

function scheduleRefresh(seconds) {
  window.clearTimeout(refreshTimeout);
  refreshTimeout = window.setTimeout(() => {
    if (dragState || pendingMoveCount > 0 || boardLoading) {
      scheduleRefresh(15);
      return;
    }

    loadBoard(false).catch(() => {});
  }, Math.max(seconds, 15) * 1000);
}

function buildMetaText(payload) {
  const itemCount = new Set(payload.columns.flatMap((column) => column.items.map((item) => item.id))).size;
  return `${itemCount} items · refreshed ${formatTimestamp(payload.fetchedAt)} · every ${payload.refreshSeconds}s`;
}

function hexToRgb(hex) {
  const normalized = String(hex || "")
    .trim()
    .replace(/^#/, "");

  const expanded =
    normalized.length === 3
      ? normalized
          .split("")
          .map((character) => character + character)
          .join("")
      : normalized;

  if (!/^[0-9a-fA-F]{6}$/.test(expanded)) {
    return {
      blue: 153,
      green: 153,
      red: 153,
    };
  }

  return {
    blue: Number.parseInt(expanded.slice(4, 6), 16),
    green: Number.parseInt(expanded.slice(2, 4), 16),
    red: Number.parseInt(expanded.slice(0, 2), 16),
  };
}

function rgbToHsl(red, green, blue) {
  const r = red / 255;
  const g = green / 255;
  const b = blue / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const lightness = (max + min) / 2;
  const delta = max - min;

  if (delta === 0) {
    return {
      h: 0,
      l: Math.round(lightness * 100),
      s: 0,
    };
  }

  const saturation =
    lightness > 0.5 ? delta / (2 - max - min) : delta / (max + min);

  let hue = 0;

  switch (max) {
    case r:
      hue = (g - b) / delta + (g < b ? 6 : 0);
      break;
    case g:
      hue = (b - r) / delta + 2;
      break;
    default:
      hue = (r - g) / delta + 4;
      break;
  }

  hue /= 6;

  return {
    h: Math.round(hue * 360),
    l: Math.round(lightness * 100),
    s: Math.round(saturation * 100),
  };
}

function renderCounterLabel(count, extraClass = "") {
  const className = [extraClass, "aggregate-labels-module__default__iK4VV", "prc-CounterLabel-CounterLabel-X-kRU"]
    .filter(Boolean)
    .join(" ");

  return `
    <span aria-hidden="true" data-variant="secondary" class="${className}">${count}</span>
    <span class="prc-VisuallyHidden-VisuallyHidden-Q0qSB">&nbsp;(${count})</span>
  `;
}

function getColumnDecoratorStyle(column) {
  if (column.id === "others") {
    return "--column-decorator-bg: var(--bgColor-muted); --column-decorator-border: var(--borderColor-default);";
  }

  return "--column-decorator-bg: var(--bgColor-accent-muted); --column-decorator-border: var(--fgColor-accent);";
}

function renderIssueIcon(item) {
  if (item.type === "PullRequest") {
    return `
      <svg color="var(--fgColor-open)" focusable="false" aria-label="Open pull request" class="octicon octicon-git-pull-request" role="img" viewBox="0 0 16 16" width="16" height="16" fill="currentColor" display="inline-block" overflow="visible" style="vertical-align: text-bottom;">
        <path d="M1.5 3.25a2.25 2.25 0 1 1 3 2.122v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.251 2.251 0 0 1 1.5 3.25Zm2.25-.75a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm0 8.75a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm6.22-8.03 1.396 1.396a.25.25 0 0 1-.177.427h-1.5v5.586a2.251 2.251 0 1 1-1.5 0V4.043h-1.5a.25.25 0 0 1-.177-.427L7.908 2.22a.25.25 0 0 1 .354 0Zm.97 9.53a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0Z"></path>
      </svg>
    `;
  }

  return `
    <svg color="var(--fgColor-open)" focusable="false" aria-label="Open issue" class="octicon octicon-issue-opened" role="img" viewBox="0 0 16 16" width="16" height="16" fill="currentColor" display="inline-block" overflow="visible" style="vertical-align: text-bottom;">
      <path d="M8 9.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z"></path>
      <path d="M8 0a8 8 0 1 1 0 16A8 8 0 0 1 8 0ZM1.5 8a6.5 6.5 0 1 0 13 0 6.5 6.5 0 0 0-13 0Z"></path>
    </svg>
  `;
}

function renderAssignees(assignees) {
  if (!Array.isArray(assignees) || assignees.length === 0) {
    return "";
  }

  const visibleAssignees = assignees.slice(0, 5);
  const avatarCount =
    visibleAssignees.length >= 4 ? "3+" : String(visibleAssignees.length);
  const assigneeList = visibleAssignees.map((assignee) => assignee.login).join(", ");

  const avatars = visibleAssignees
    .map((assignee) => {
      const login = escapeHtml(assignee.login);
      const avatarUrl = escapeHtml(assignee.avatarUrl);

      return `
        <span tabindex="-1" class="pc-AvatarItem prc-AvatarStack-AvatarItem-70eW3 pc-AvatarItem memex-AvatarItem assignee-stack-module__clickableAvatarWrapper__QY8tS" role="img" aria-label="${login}">
          <img data-component="Avatar" class="prc-Avatar-Avatar-0xaUi" alt="${login}" width="20" height="20" loading="lazy" src="${avatarUrl}" style="--avatarSize-regular: 20px;" />
        </span>
      `;
    })
    .join("");

  return `
    <figure class="assignee-stack-module__assigneeStackWrapper__jH8XR">
      <figcaption class="prc-VisuallyHidden-VisuallyHidden-Q0qSB">Assignees: ${escapeHtml(assigneeList)}</figcaption>
      <span data-variant="cascade" data-shape="circle" data-avatar-count="${avatarCount}" data-align-right="" data-responsive="" class="pc-AvatarStack--variant pc-AvatarStack--shape pc-AvatarStack--right assignee-stack-module__AvatarStack__g6DIa prc-AvatarStack-AvatarStack-vkIK2" style="--stackSize-narrow: 20px; --stackSize-regular: 20px; --stackSize-wide: 20px;">
        <div class="pc-AvatarStackBody prc-AvatarStack-AvatarStackBody-JFK4u">
          ${avatars}
        </div>
      </span>
    </figure>
  `;
}

function renderLabels(labels) {
  if (!Array.isArray(labels) || labels.length === 0) {
    return "";
  }

  const content = labels
    .map((label) => {
      const { red, green, blue } = hexToRgb(label.color);
      const { h, s, l } = rgbToHsl(red, green, blue);

      return `
        <li class="card-label-module__cardLabel__uGmun">
          <span class="prc-Token-TokenBase-te5-F prc-Token-IssueLabel-2IazM" data-cursor-is-interactive="false" data-size="medium" data-has-remove-button="false" style="--label-r: ${red}; --label-g: ${green}; --label-b: ${blue}; --label-h: ${h}; --label-s: ${s}; --label-l: ${l};">
            <span class="prc-Token-TokenTextContainer-cOUaD">
              <span class="prc-Text-Text-9mHv3">${escapeHtml(label.name)}</span>
            </span>
          </span>
        </li>
      `;
    })
    .join("");

  return `<ul aria-label="Fields" class="card-internal-content-module__Box_2__IKrk1">${content}</ul>`;
}

function getCardOpenUrl(item) {
  if (item.type === "PullRequest" && item.sourceUrl) {
    return item.sourceUrl;
  }

  return item.boardUrl;
}

function getCardIdentity(item) {
  return String(item.instanceId || `${item.id}:${item.columnId || "others"}`);
}

function getCardDomId(item) {
  return getCardIdentity(item).replace(/[^a-zA-Z0-9_-]+/g, "-");
}

function renderCard(item) {
  const cardDomId = getCardDomId(item);
  const titleId = `board-card-title-${cardDomId}`;
  const headerIconId = `board-card-header-icon-${cardDomId}`;
  const headerTitleId = `board-card-header-title-${cardDomId}`;
  const boardUrl = escapeHtml(item.boardUrl);
  const openUrl = escapeHtml(getCardOpenUrl(item));
  const kicker = item.number ? `${item.repositoryShort} #${item.number}` : item.repositoryShort;
  const pendingClass = item.pendingMove ? " issue-card--pending" : "";
  const instanceId = escapeHtml(getCardIdentity(item));

  return `
    <article class="card-base-with-sash-module__CardBaseWithSash__O46HI index-module__CardBaseWithSash__v6Jl5 board-view-column-card card-base-module__CardBase__jJ0gF issue-card${pendingClass}" role="link" tabindex="0" data-board-url="${boardUrl}" data-open-url="${openUrl}" data-instance-id="${instanceId}" data-item-id="${escapeHtml(item.id)}" data-column-id="${escapeHtml(item.columnId || "")}" data-status="${escapeHtml(item.status)}" aria-disabled="${item.pendingMove ? "true" : "false"}" aria-labelledby="${titleId} ${headerIconId} ${headerTitleId}">
      <div class="card-internal-content-module__Box__wLqy7">
        <div class="card-internal-content-module__Box_1__z82N2">
          <div class="card-internal-content-module__Header__fyU_V">
            <div class="header-module__Box_2__HkbGJ">
              <div class="header-module__Box_4__LE01B">
                <div id="${headerIconId}" class="header-module__Box_5__wNMnt">
                  ${renderIssueIcon(item)}
                </div>
                <div id="${headerTitleId}">
                  <span class="header-module__Text__tuFRi">${escapeHtml(kicker)}</span>
                </div>
              </div>
              <div class="header-module__Box_3__wSUYC">${renderAssignees(item.assignees)}</div>
            </div>
          </div>
          <a class="prc-Link-Link-9ZwDx issue-link" role="button" href="${openUrl}" target="_blank" rel="noreferrer" tabindex="-1">
            <h3 id="${titleId}" class="d-inline f5 text-normal issue-title-heading">
              <span class="title-module__SanitizedHtml_1__GLq2j prc-Text-Text-9mHv3">${escapeHtml(item.title)}</span>
            </h3>
          </a>
        </div>
        ${renderLabels(item.labels)}
      </div>
    </article>
  `;
}

function sectionMatchesItem(section, item) {
  return section.statusKeys.includes(normalizeStatusKey(item.status));
}

function getItemsForSection(items, section) {
  return items.filter((item) => sectionMatchesItem(section, item));
}

function buildStatusSection(status, className = "status-section--other") {
  return {
    id: `status:${normalizeStatusKey(status).replace(/[^a-z0-9]+/g, "-")}`,
    title: status,
    className,
    statusKeys: [normalizeStatusKey(status)],
  };
}

function buildDynamicSections(items) {
  const dynamicStatuses = new Map();

  for (const item of items) {
    const statusKey = normalizeStatusKey(item.status);

    if (!statusKey || knownSectionByStatus.has(statusKey)) {
      continue;
    }

    const existing = dynamicStatuses.get(statusKey);

    if (existing) {
      existing.minStatusIndex = Math.min(existing.minStatusIndex, item.statusIndex);
      continue;
    }

    dynamicStatuses.set(statusKey, {
      minStatusIndex: item.statusIndex,
      status: item.status,
    });
  }

  return [...dynamicStatuses.values()]
    .sort((left, right) => {
      if (left.minStatusIndex !== right.minStatusIndex) {
        return left.minStatusIndex - right.minStatusIndex;
      }

      return left.status.localeCompare(right.status);
    })
    .map((entry) => buildStatusSection(entry.status));
}

function buildSectionList(items) {
  const dynamicSections = buildDynamicSections(items);
  const visibleKnownSections = [];

  for (const section of SECTION_ORDER) {
    const model = {
      ...section,
      statusKeys: section.statuses.map(normalizeStatusKey),
    };

    if (getItemsForSection(items, model).length > 0) {
      visibleKnownSections.push(model);
    }
  }

  const doneSection = visibleKnownSections.find((section) => section.id === "done");
  const sectionsBeforeDone = visibleKnownSections.filter((section) => section.id !== "done");

  return doneSection
    ? [...sectionsBeforeDone, ...dynamicSections, doneSection]
    : [...sectionsBeforeDone, ...dynamicSections];
}

function renderSection(section, items) {
  const emptyClass = items.length === 0 ? " status-section--empty" : "";

  return `
    <section class="status-section ${section.className}${emptyClass}" data-section-id="${section.id}" data-target-status="${escapeHtml(section.title)}">
      <div class="status-section__header">
        <div class="status-section__heading">
          <span class="status-section__decorator" aria-hidden="true"></span>
          <span class="status-section__heading-text">${escapeHtml(section.title)}</span>
        </div>
        ${renderCounterLabel(items.length)}
      </div>
      <div class="status-section__cards">${items.map(renderCard).join("")}</div>
    </section>
  `;
}

function renderColumn(column, visibleSections) {
  const sectionList =
    column.id === "others"
      ? buildSectionList(column.items)
      : visibleSections;

  const sections = sectionList
    .map((section) => {
      const items = getItemsForSection(column.items, section);
      return renderSection(section, items);
    })
    .join("");

  const subtitle = column.login ? column.login : "Unmapped assignees";

  return `
    <section class="column-frame-module__Box__Lwsm5 visible column-module__ColumnFrame__F09m9 owners-column" data-column-id="${column.id}" data-column-login="${escapeHtml(column.login || "")}" data-accept-drop="${column.id === "others" ? "false" : "true"}" data-sync-sections="${column.id === "others" ? "false" : "true"}">
      <div class="column-frame-module__Box_1__PQeok">
        <div class="column-module__Box__JRlO_">
          <div class="column-module__Box_1__j7289">
            <div tabindex="-1" class="editable-column-name-module__Box__A9XtT">
              <span class="ColorDecorator-module__ColorDecoratorMain__S7eSG owners-column__decorator" style="${getColumnDecoratorStyle(column)}" aria-hidden="true"></span>
              <h2 class="owners-column__title">
                <span class="editable-column-name-module__SanitizedHtml__s_3Ye prc-Text-Text-9mHv3">${escapeHtml(column.title)}</span>
              </h2>
              ${renderCounterLabel(column.items.length, "editable-column-name-module__AggregateLabels__Lbh6O")}
            </div>
          </div>
        </div>
        <span class="column-module__SanitizedHtml__TzKwC prc-Text-Text-9mHv3">${escapeHtml(subtitle)}</span>
        <div class="column-drop-zone column-module__Box_4__XX8e9 owners-column__body">
          ${sections || '<div class="empty-state">No matching items.</div>'}
        </div>
      </div>
    </section>
  `;
}

function getVisibleSections(columns) {
  const teamItems = columns.flatMap((column) => column.items);
  return buildSectionList(teamItems);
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

function compareBoardItems(left, right, statusOrder) {
  const bucketRank = {
    "in-progress": 0,
    "in-review": 1,
    other: 2,
    done: 3,
  };
  const leftBucket = bucketRank[getStatusBucket(left.status)] ?? 2;
  const rightBucket = bucketRank[getStatusBucket(right.status)] ?? 2;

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

function findItemLocation(boardData, instanceId) {
  for (let columnIndex = 0; columnIndex < boardData.columns.length; columnIndex += 1) {
    const column = boardData.columns[columnIndex];
    const itemIndex = column.items.findIndex((item) => getCardIdentity(item) === instanceId);

    if (itemIndex !== -1) {
      return {
        column,
        columnIndex,
        item: column.items[itemIndex],
        itemIndex,
      };
    }
  }

  return null;
}

function getTeamLoginSet(boardData) {
  return new Set(
    boardData.columns
      .filter((column) => column.id !== "others")
      .map((column) => column.id.toLowerCase()),
  );
}

function getKnownUser(boardData, login, fallbackTitle = null) {
  const normalizedLogin = String(login || "").trim().toLowerCase();

  if (!normalizedLogin) {
    return null;
  }

  for (const column of boardData.columns) {
    for (const item of column.items) {
      const match = item.assignees.find((assignee) => assignee.login.toLowerCase() === normalizedLogin);

      if (match) {
        return {
          ...match,
        };
      }
    }
  }

  return {
    avatarUrl: `https://github.com/${encodeURIComponent(login)}.png?size=40`,
    login,
    name: fallbackTitle || login,
  };
}

function getMatchingColumnIdsForAssignees(assignees, teamLogins) {
  return [
    ...new Set(
      assignees
        .map((assignee) => String(assignee?.login || "").trim().toLowerCase())
        .filter((login) => login && teamLogins.has(login)),
    ),
  ];
}

function applyOptimisticMove(boardData, move) {
  const nextBoard = structuredClone(boardData);
  const sourceLocation = findItemLocation(nextBoard, move.instanceId);

  if (!sourceLocation) {
    return null;
  }

  const targetColumn = nextBoard.columns.find((column) => column.id === move.targetColumnId);

  if (!targetColumn) {
    return null;
  }

  const sourceItem = sourceLocation.item;
  const sameColumn = sourceLocation.column.id === move.targetColumnId;
  const sameStatus = normalizeStatusKey(sourceItem.status) === normalizeStatusKey(move.targetStatus);

  if (sameColumn && sameStatus) {
    return null;
  }

  const statusOrder = new Map(nextBoard.statusNames.map((status, index) => [status, index]));
  const targetColumnTitle = targetColumn.title;
  const teamLogins = getTeamLoginSet(nextBoard);
  const updatedAssignees = sourceItem.assignees.filter(
    (assignee) =>
      !teamLogins.has(assignee.login.toLowerCase()) ||
      assignee.login.toLowerCase() === move.targetColumnId.toLowerCase(),
  );

  if (move.targetColumnId !== "others" && !updatedAssignees.some((assignee) => assignee.login.toLowerCase() === move.targetColumnId.toLowerCase())) {
    updatedAssignees.unshift(getKnownUser(nextBoard, targetColumn.login || move.targetColumnId, targetColumnTitle));
  }

  const matchedColumnIds = getMatchingColumnIdsForAssignees(updatedAssignees, teamLogins);
  const nextColumnIds = matchedColumnIds.length > 0 ? matchedColumnIds : ["others"];
  const baseItem = {
    ...sourceItem,
    assignees: updatedAssignees,
    matchedColumnIds,
    pendingMove: true,
    status: move.targetStatus,
    statusBucket: getStatusBucket(move.targetStatus),
    statusIndex: statusOrder.get(move.targetStatus) ?? Number.MAX_SAFE_INTEGER,
  };

  for (const column of nextBoard.columns) {
    column.items = column.items.filter((item) => item.id !== move.itemId);
  }

  for (const columnId of nextColumnIds) {
    const destinationColumn = nextBoard.columns.find((column) => column.id === columnId);

    if (!destinationColumn) {
      continue;
    }

    destinationColumn.items.push({
      ...baseItem,
      columnId,
      instanceId: `${baseItem.id}:${columnId}`,
    });
  }

  for (const column of nextBoard.columns) {
    column.items.sort((left, right) => compareBoardItems(left, right, statusOrder));
  }

  return nextBoard;
}

function resolveDropTarget(clientX, clientY) {
  const hoveredElement = document.elementFromPoint(clientX, clientY);
  const column = hoveredElement?.closest('.owners-column[data-accept-drop="true"]');

  if (!column) {
    return null;
  }

  const sectionElements = Array.from(column.querySelectorAll(".status-section"));

  if (sectionElements.length === 0) {
    return null;
  }

  const hoveredSection = hoveredElement.closest(".status-section");
  const section =
    hoveredSection && hoveredSection.closest(".owners-column") === column
      ? hoveredSection
      : sectionElements.reduce((nearest, candidate) => {
          if (!nearest) {
            return candidate;
          }

          const nearestRect = nearest.getBoundingClientRect();
          const candidateRect = candidate.getBoundingClientRect();
          const nearestDistance = Math.abs(clientY - (nearestRect.top + nearestRect.height / 2));
          const candidateDistance = Math.abs(clientY - (candidateRect.top + candidateRect.height / 2));

          return candidateDistance < nearestDistance ? candidate : nearest;
        }, null);

  if (!section) {
    return null;
  }

  return {
    columnElement: column,
    columnId: column.dataset.columnId,
    sectionElement: section,
    targetStatus: section.dataset.targetStatus,
  };
}

function setActiveDropTarget(target) {
  const activeElements = board.querySelectorAll(".owners-column--drop-target, .status-section--drop-target");

  for (const element of activeElements) {
    element.classList.remove("owners-column--drop-target", "status-section--drop-target");
  }

  if (!target) {
    return;
  }

  target.columnElement.classList.add("owners-column--drop-target");
  target.sectionElement.classList.add("status-section--drop-target");
}

function syncSectionHeights() {
  const sections = Array.from(board.querySelectorAll(".status-section"));

  for (const section of sections) {
    section.style.minHeight = "";
  }

  if (window.innerWidth < 768) {
    return;
  }

  for (const sectionInfo of SECTION_ORDER) {
    const rowSections = Array.from(
      board.querySelectorAll(
        `.owners-column[data-sync-sections="true"] .status-section[data-section-id="${sectionInfo.id}"]`,
      ),
    );

    if (rowSections.length === 0) {
      continue;
    }

    const maxHeight = Math.max(...rowSections.map((section) => section.offsetHeight));

    for (const section of rowSections) {
      section.style.minHeight = `${maxHeight}px`;
    }
  }
}

function scheduleSectionHeightSync() {
  window.cancelAnimationFrame(sectionSyncFrame);
  sectionSyncFrame = window.requestAnimationFrame(() => {
    sectionSyncFrame = 0;
    syncSectionHeights();
  });
}

function renderBoard(payload) {
  currentBoardData = payload;
  const visibleSections = getVisibleSections(payload.columns);
  boardTitle.textContent = payload.project.title || "Owners Board";
  document.title = `${payload.project.title || "Owners Board"} · Owners Board`;
  boardMeta.textContent = buildMetaText(payload);

  if (githubBoardLink) {
    githubBoardLink.href = payload.project.viewUrl;
  }

  setServerBanner(payload.warning || "", Boolean(payload.stale));
  board.innerHTML = payload.columns.map((column) => renderColumn(column, visibleSections)).join("");
  scheduleSectionHeightSync();
}

function renderError(message) {
  boardTitle.textContent = "Owners Board";
  document.title = "Owners Board";
  boardMeta.textContent = "Unable to load project data.";
  setServerBanner(message, true);
  board.innerHTML = `<div class="empty-state">${escapeHtml(message)}</div>`;
}

function openBoardUrl(url) {
  if (!url) {
    return;
  }

  window.open(url, "_blank", "noopener,noreferrer");
}

function handleBoardWheel(event) {
  if (event.ctrlKey) {
    return;
  }

  const horizontalDelta =
    Math.abs(event.deltaX) > 0
      ? event.deltaX
      : event.shiftKey && Math.abs(event.deltaY) > 0
        ? event.deltaY
        : 0;

  if (horizontalDelta === 0) {
    return;
  }

  const maxScrollLeft = board.scrollWidth - board.clientWidth;

  if (maxScrollLeft <= 0) {
    return;
  }

  const nextScrollLeft = Math.min(Math.max(board.scrollLeft + horizontalDelta, 0), maxScrollLeft);

  if (nextScrollLeft === board.scrollLeft) {
    return;
  }

  board.scrollLeft = nextScrollLeft;
  event.preventDefault();
}

function createDragGhost(card) {
  const rect = card.getBoundingClientRect();
  const ghost = card.cloneNode(true);

  ghost.classList.add("drag-ghost");
  ghost.setAttribute("aria-hidden", "true");
  ghost.style.width = `${rect.width}px`;
  ghost.style.height = `${rect.height}px`;
  ghost.style.left = "0";
  ghost.style.top = "0";
  ghost.style.transform = `translate(${rect.left}px, ${rect.top}px)`;
  document.body.append(ghost);

  return {
    element: ghost,
    height: rect.height,
    rect,
    width: rect.width,
  };
}

function updateDragGhostPosition(ghostState, clientX, clientY) {
  if (!ghostState?.element) {
    return;
  }

  const x = clientX - ghostState.width / 2;
  const y = clientY - Math.min(32, ghostState.height / 2);
  ghostState.element.style.transform = `translate(${x}px, ${y}px) rotate(1deg)`;
}

function removeDragGhost(ghostState, targetRect = null) {
  if (!ghostState?.element) {
    return;
  }

  const ghost = ghostState.element;
  ghost.classList.add("drag-ghost--settling");

  if (targetRect) {
    ghost.style.transform = `translate(${targetRect.left}px, ${targetRect.top}px) scale(0.98)`;
  }

  ghost.style.opacity = "0";
  window.setTimeout(() => {
    ghost.remove();
  }, 180);
}

function teardownDragState({ settleToSource = false } = {}) {
  if (!dragState) {
    return;
  }

  window.removeEventListener("pointermove", handleDragPointerMove, true);
  window.removeEventListener("pointerup", handleDragPointerUp, true);
  window.removeEventListener("pointercancel", handleDragPointerCancel, true);
  window.removeEventListener("blur", handleDragWindowBlur);
  document.body.classList.remove("is-board-dragging");
  dragState.sourceCard?.classList.remove("issue-card--drag-source");
  setActiveDropTarget(null);
  removeDragGhost(dragState.ghost, settleToSource ? dragState.sourceRect : null);
  dragState = null;
}

async function submitMoveRequest(moveRequest) {
  const response = await fetch("/api/move", {
    body: JSON.stringify(moveRequest),
    headers: {
      "Content-Type": "application/json",
    },
    method: "POST",
  });
  const payload = await response.json();

  if (!response.ok) {
    throw new Error(payload.error || `Request failed with status ${response.status}.`);
  }

  return payload;
}

async function performOptimisticMove(move) {
  const optimisticBoard = applyOptimisticMove(currentBoardData, move);

  if (!optimisticBoard) {
    return;
  }

  pendingMoveCount += 1;
  renderRefreshButtonState();
  renderBoard(optimisticBoard);

  try {
    const payload = await submitMoveRequest({
      assignees: move.item.assignees,
      currentColumnId: move.sourceColumnId,
      currentStatus: move.item.status,
      itemId: move.item.id,
      itemType: move.item.type,
      number: move.item.number,
      repository: move.item.repository,
      targetColumnId: move.targetColumnId,
      targetStatus: move.targetStatus,
    });

    if (payload.warning) {
      setTransientBanner(payload.warning, true);
    } else if (!payload.noop) {
      setTransientBanner(payload.message || "Item updated.");
    }
  } catch (error) {
    setTransientBanner(error.message || "Unable to update item.", true);
  } finally {
    pendingMoveCount = Math.max(0, pendingMoveCount - 1);
    renderRefreshButtonState();
    await loadBoard(true);
  }
}

function beginDrag(event, card) {
  if (
    dragState ||
    boardLoading ||
    pendingMoveCount > 0 ||
    event.button !== 0 ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    event.pointerType === "touch"
  ) {
    return;
  }

  const instanceId = card.dataset.instanceId;
  const itemId = card.dataset.itemId;

  if (!instanceId || !itemId || !currentBoardData) {
    return;
  }

  const sourceLocation = findItemLocation(currentBoardData, instanceId);

  if (!sourceLocation) {
    return;
  }

  dragState = {
    currentX: event.clientX,
    currentY: event.clientY,
    ghost: null,
    item: sourceLocation.item,
    itemId,
    instanceId,
    pointerId: event.pointerId,
    sourceCard: card,
    sourceColumnId: sourceLocation.column.id,
    sourceRect: card.getBoundingClientRect(),
    startX: event.clientX,
    startY: event.clientY,
    started: false,
    target: null,
  };

  window.addEventListener("pointermove", handleDragPointerMove, true);
  window.addEventListener("pointerup", handleDragPointerUp, true);
  window.addEventListener("pointercancel", handleDragPointerCancel, true);
  window.addEventListener("blur", handleDragWindowBlur);
}

function startDragInteraction() {
  if (!dragState || dragState.started) {
    return;
  }

  dragState.started = true;
  dragState.ghost = createDragGhost(dragState.sourceCard);
  dragState.sourceCard.classList.add("issue-card--drag-source");
  document.body.classList.add("is-board-dragging");
  updateDragGhostPosition(dragState.ghost, dragState.currentX, dragState.currentY);
}

function handleDragPointerMove(event) {
  if (!dragState || event.pointerId !== dragState.pointerId) {
    return;
  }

  dragState.currentX = event.clientX;
  dragState.currentY = event.clientY;

  if (!dragState.started) {
    const deltaX = event.clientX - dragState.startX;
    const deltaY = event.clientY - dragState.startY;

    if (Math.hypot(deltaX, deltaY) < 6) {
      return;
    }

    startDragInteraction();
  }

  event.preventDefault();
  updateDragGhostPosition(dragState.ghost, event.clientX, event.clientY);
  dragState.target = resolveDropTarget(event.clientX, event.clientY);
  setActiveDropTarget(dragState.target);
}

function handleDragPointerCancel() {
  teardownDragState({
    settleToSource: true,
  });
}

function handleDragWindowBlur() {
  teardownDragState({
    settleToSource: true,
  });
}

function handleDragPointerUp(event) {
  if (!dragState || event.pointerId !== dragState.pointerId) {
    return;
  }

  const activeDrag = dragState;
  const wasDragging = activeDrag.started;
  const target = activeDrag.target;

  if (!wasDragging) {
    teardownDragState();
    return;
  }

  suppressClickUntil = performance.now() + 250;
  const isSameDestination =
    target &&
    target.columnId === activeDrag.sourceColumnId &&
    normalizeStatusKey(target.targetStatus) === normalizeStatusKey(activeDrag.item.status);

  if (!target || target.columnId === "others" || isSameDestination) {
    teardownDragState({
      settleToSource: true,
    });

    if (!target || target.columnId === "others") {
      setTransientBanner("Drop onto a named team column to update ownership or status.", true);
    }

    return;
  }

  teardownDragState();

  performOptimisticMove({
    item: activeDrag.item,
    itemId: activeDrag.item.id,
    instanceId: activeDrag.instanceId,
    sourceColumnId: activeDrag.sourceColumnId,
    targetColumnId: target.columnId,
    targetStatus: target.targetStatus,
  }).catch((error) => {
    setTransientBanner(error.message || "Unable to update item.", true);
  });
}

async function loadBoard(forceRefresh = false) {
  const requestId = ++latestRequestId;

  setBoardLoading(true);
  board.setAttribute("aria-busy", "true");

  try {
    const response = await fetch(forceRefresh ? "/api/board?refresh=1" : "/api/board", {
      cache: "no-store",
    });
    const payload = await response.json();

    if (!response.ok) {
      throw new Error(payload.error || `Request failed with status ${response.status}.`);
    }

    if (requestId !== latestRequestId) {
      return;
    }

    renderBoard(payload);
    scheduleRefresh(payload.refreshSeconds);
  } catch (error) {
    if (requestId !== latestRequestId) {
      return;
    }

    renderError(error.message || "Unable to load project data.");
    scheduleRefresh(currentBoardData?.refreshSeconds || 60);
  } finally {
    if (requestId === latestRequestId) {
      board.removeAttribute("aria-busy");
      setBoardLoading(false);
    }
  }
}

refreshButton?.addEventListener("click", () => {
  if (pendingMoveCount > 0) {
    return;
  }

  loadBoard(true).catch(() => {});
});

board.addEventListener("pointerdown", (event) => {
  const card = event.target.closest("[data-instance-id]");

  if (!card || card.getAttribute("aria-disabled") === "true") {
    return;
  }

  beginDrag(event, card);
});

board.addEventListener("wheel", handleBoardWheel, {
  passive: false,
});

board.addEventListener("click", (event) => {
  if (performance.now() < suppressClickUntil) {
    event.preventDefault();
    return;
  }

  if (event.target.closest("a[href]")) {
    return;
  }

  const card = event.target.closest("[data-open-url]");

  if (!card || card.getAttribute("aria-disabled") === "true") {
    return;
  }

  openBoardUrl(card.dataset.openUrl);
});

board.addEventListener("keydown", (event) => {
  const card = event.target.closest("[data-open-url]");

  if (!card || card.getAttribute("aria-disabled") === "true" || (event.key !== "Enter" && event.key !== " ")) {
    return;
  }

  event.preventDefault();
  openBoardUrl(card.dataset.openUrl);
});

window.addEventListener("resize", () => {
  scheduleSectionHeightSync();
});

renderRefreshButtonState();
loadBoard().catch(() => {});

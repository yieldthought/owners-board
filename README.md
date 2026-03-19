# Owners Board

Local read-only board view for a GitHub Project v2, grouped by assignee instead of GitHub's built-in project views.

## Requirements

- Node.js 20+.
- `gh` installed and authenticated with `project` scope.

## Run

1. For a private local setup, copy `config/team.example.json` to `config/team.local.json`.
2. Edit `config/team.local.json` and add the GitHub usernames you want as columns.
3. Start the app:

```bash
npm start
```

4. Open `http://localhost:4318`.

If `config/team.local.json` does not exist, the app falls back to the tracked `config/team.json`.

## Config

- `config/team.json`: tracked generic template
- `config/team.local.json`: ignored local override for your real project/team

Example:

```json
{
  "project": {
    "owner": "your-org",
    "number": 1,
    "view": 1,
    "title": "Owners Board"
  },
  "refreshSeconds": 60,
  "othersTitle": "Others",
  "columns": [
    { "login": "alice", "title": "Alice" },
    { "login": "bob", "title": "Bob" },
    { "login": "carol", "title": "Carol" }
  ]
}
```

## Notes

- Cards link to the GitHub project view with the project item opened in the side pane.
- Pull request cards open the pull request directly.
- Ownership is derived from the issue assignee list exposed by the project item.
- If an issue has multiple assignees from your configured team, the first matching username in the config wins.
- Anything with no matching configured assignee is placed in `Others`.
- `config/team.local.json` is ignored by git so you can keep your real team mapping out of the public repo.

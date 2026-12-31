# The data of a company for its owner · EKP-10

OFF unless FULL_DATA_EXPORT is "true". While it is off the three routes answer 404 and the web app shows no button.

- GET /api/v1/export/:companyId/data answers `{ "available": true }` to an owner. The web app asks it before it shows the button.
- POST /api/v1/export/:companyId/data starts an export and answers its first page. Five starts per person and hour. One line in the activity log.
- POST /api/v1/export/:companyId/data/page with exactly `{ "cursor" }` answers the next one. `nextCursor: null` is the end.

Only the OWNER of the workspace who is also a member of the company (`company:export-data` in lib/rbac.ts). Both are asked again on
every page. The cursor is sealed for the person, the workspace and the company, and is good for one hour.

One page holds one list, oldest first: `runs` (results), `runSteps` (results of the steps), `memory`, `contacts`. What is written after the
start is not in it. The first page also carries `workflows.teamFile`: the text that POST /api/v1/marketplace/templates/file/import takes. That format
leaves out private names, descriptions and instructions (templates/team-file.ts), and it is null when it cannot hold this company.
The web app saves that text unchanged as a file of its own, writes its name into the data file, and says it when there is none.

Not in it: chats (each person gets the own ones, user/personal-export.ts), what a run was given and how it reasoned, records of tools and
costs, pictures and sounds an agent made (media/media-assets.ts), deals, connections, keys, instruction texts of the agents and vectors of the memory.

Every text passes lib/export-mask.ts. It masks what looks like a key or a password. It cannot see a password that is written as an ordinary word.

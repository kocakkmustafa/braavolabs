# A code job for the person's own computer (KOD-02)

One place writes the stored work of such a job, so that nobody has to write a pipeline step as JSON. It uses only what the
executor already carries out: `computer.remote-exec`, one ssh or docker command (`executor-contract.md`, "Remote command input").
Creating a job starts nothing and gives no authority: a person starts it from the phone (`computer-target.md`), approves the exact
command there, and the computer runs it only in a place that its user named on that computer.

Switch: `COMPUTER_TARGET`, OFF, with everything it needs. While it is off both routes answer 404 and the web shows nothing of it.

| Method and path | Body | Answer |
|---|---|---|
| `GET /api/v1/pipelines/code-jobs/templates` | none | `{templates:[{id, folder, plain}]}`: the command with a project folder and without one |
| `POST /api/v1/pipelines/code-jobs` | `{companyId, name, remote:"ssh"\|"docker", target, template, folder?}`, or `template:"own"` with `command` and no folder | `201 {id, name, computerWork:{text, hash}}`: a `SEQUENTIAL` pipeline, started by hand, with one step for a computer |

Refusals: 400 for a body of another form, 404 for a company the caller is no member of, 409 `CODE_JOB_AGENT` (the runner writes every step
to an agent, and the company has none), 422 `CODE_JOB_COMMAND` (pipes, redirects, variables, several lines: the computer would refuse it).
One exception, the same as in the executor contract: for a server, a command that is quoted as a whole (`'cd app && npm test'`) goes to that
server's shell as it stands, and the phone shows it as it stands.

Templates: `npm-test`, `npm-build`, `make-test`, `pytest`, `git-status`. They run what the project itself defines under that name, so a
project's own test script decides what happens there. The web form is under "New pipeline" on the workflows page.

## Limits

- Everybody who can read the workspace can read the command. No password or key belongs in it; the form says so, nothing checks it.
- ssh options (`-p`, `-l`) are not offered here. A step written through the pipeline API may carry them.
- A folder with a space, or one that starts with `~`, is refused.
- The web has no button that starts the job; the phone app has.

## A job that starts a coding agent: not possible today

No job kind does this, and none was added. What is missing, in the order it would have to come:

1. A kind of its own in the executor contract: which agent program, which folder, which text it is given, which rights, and an end (time, spend). As
   `computer.remote-exec` it would be one command whose consequences nobody could read before the yes.
2. The review of that kind on the phone: the text of the task, the folder and the limits, bound to the grant by hash.
3. A host part in the command line and the desktop app that starts the program inside those limits, reports its spend and stops it on request.
4. A decision whether every action of that agent asks again or the grant covers a bounded session. Today one grant covers exactly one effect.

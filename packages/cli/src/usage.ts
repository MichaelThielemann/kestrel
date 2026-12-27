import { readFileSync } from "node:fs";

export const USAGE = `usage: kestrel [command] [options]

commands:
  start      start the project in the current directory (the default)
  check      check the project's boot without starting it
  explain    show a pipeline or an event: steps, emitted events, listeners, delivery
  manifest   print the project's manifest: modules, contracts, pipelines, triggers
  openapi    write an OpenAPI 3.1 document for the project's HTTP triggers
  upgrade    check, fix, data or migrate: the major-version upgrade assistant
  status     the state of an environment: app, replica, backups, open runs and locks
  backup     create, list, verify or prune verified backups of an environment
  restore    restore a backup over an environment, or into a local directory
  update     prepare, accept, roll back or resume an update of an environment
  user       set the password or reset the second factor of an account, without signing in
  transfer   export a running server's content, media and users to a file, or import such a file
  help       show this text, or a command's usage

status, backup, restore and update need @michaelthielemann/kestrel-ops in the project and read
kestrel.environments.json. kestrel --version prints the version; kestrel help <command> shows a
command's options.`;

export const COMMAND_USAGE: Readonly<Record<string, string>> = {
  start: "usage: kestrel [start]\n\nStarts the project in the current directory. Takes no options.",
  check:
    "usage: kestrel check [--root <dir>] [--json] [--fail-on error|warning] [--run-setup <use>]... [--no-plugins] [--db <file>]",
  explain:
    "usage: kestrel explain <pipeline> [--json | --mermaid] [--depth <n>] [--root <dir>] [--run-setup <use>]... [--no-plugins]\n       kestrel explain --event <name> [--json | --mermaid] [--depth <n>] [--root <dir>] [--run-setup <use>]... [--no-plugins]",
  manifest: "usage: kestrel manifest [--json] [--root <dir>] [--run-setup <use>]... [--no-plugins]",
  openapi:
    "usage: kestrel openapi [--out <file>] [--title <t>] [--version <v>] [--server <url>] [--mount <path>] [--root <dir>] [--run-setup <use>]... [--no-plugins]",
  upgrade:
    "usage: kestrel upgrade check|fix|data [options] [--no-plugins]\n       kestrel upgrade migrate --db <copy> --blobs-dir <dir> [--root <dir>] [--plan] [--answers <file>] [--media-prefix <prefix>] [--originals-gone] [--json]\n\nSee docs/upgrading.md for the options of each subcommand.",
  status:
    "usage: kestrel status [--env <name>] [--json]\n\nNeeds @michaelthielemann/kestrel-ops in the project.\nexit codes: 0 no problem, 1 a problem found, 2 usage or configuration error",
  backup:
    "usage: kestrel backup create [--freeze] [--kind manual|scheduled|cutover]\n       kestrel backup list\n       kestrel backup verify <id>\n       kestrel backup prune [--dry-run]\n\nNeeds @michaelthielemann/kestrel-ops in the project.\n\ncommon options: --env <name>, --json, --yes, --answers <file>, --keep, --break-lock\nexit codes: 0 done, 1 a check failed or a step was refused, 2 usage or configuration error",
  restore:
    "usage: kestrel restore --backup <id> [--no-safety-backup]\n       kestrel restore (--at <time> | --generation <name>) [--no-safety-backup]\n       kestrel restore --to local <dir> (--backup <id> [--with-media] | --latest | --at <time> | --generation <name>) [--keep-sessions | --scrub-accounts]\n\nNeeds @michaelthielemann/kestrel-ops in the project.\n\ncommon options: --env <name>, --json, --yes, --answers <file>, --keep, --break-lock\nexit codes: 0 done, 1 a check failed or a step was refused, 2 usage or configuration error",
  user: "usage: kestrel user set-password <name> [--root <dir>]\n       kestrel user reset-mfa <name> [--root <dir>]\n\nset-password sets a new password for the account <name> of the project's user module (authn-multi), ends its\nsessions and changes nothing else. The password is read without echo, twice, from a terminal, or as the first\nline of standard input; it is never an argument, and is never printed or logged. It must meet the module's\nminPasswordLength and is stored in its hashFormat.\n\nreset-mfa removes the second factor of the account (mfa-totp) and ends its sessions. With requireEnrollmentCode\nit prints the enrollment code the next setup needs, on standard output only; without it the account sets up a\nnew factor with its password alone. An account without a factor is left as it is, unless requireEnrollmentCode\nis set, where it gets a code.\n\nThe server must be stopped: the project's persistence is opened as the server opens it, and its instance lock\nrefuses the command while a server holds the file. No trigger starts, and only the user module, mfa-totp for\nreset-mfa, the audit module and what they require boot. With an audit module the\nchange is recorded with the actor \"cli\" and the account's id; if the entry cannot be written, the change stands\nand a warning says why.\nexit codes: 0 done, 1 refused or failed, 2 usage or configuration error",
  transfer:
    "usage: kestrel transfer export --url <server> (--user <name> | --email <address>) (--content <collection>... | --media | --users) [--locale <locale>]... [--omit-hidden-blocks] [--out <file>] [--force]\n       kestrel transfer import <file> --url <server> (--user <name> | --email <address>) --mode migration|import [--conflict skip|overwrite|stop] [--include-broken] [--omit-hidden-blocks] [--remove-hidden-blocks] [--remove-undeclared] [--part-bytes <n>] [--report <file>] [--yes]\n\ncommon options: --code <one-time code>, --openapi <url or file>, --path <step>=<METHOD> <path>, --poll <ms>, --json\n\nSigns in to the running server at <server> (https; plain http only for localhost) with an existing account; the\npassword, and the code of a second factor when the account asks for one and --code is not given, are read without\necho from a terminal, or as the first and second line of standard input. At the end the session is logged out. The operations are found in the server's API description\n(<server>/openapi.json, or --openapi) as the ones whose pipelines run authn.login and the transfer.* steps; --path\ngives one directly, e.g. --path \"transfer.job=GET /transfer/jobs/{id}\"; for the job and report, an operation running\ntransfer.readJob:<kind> or transfer.readReport:<kind> of the command's kind comes before one running the unscoped step. An export is downloaded in parts into a temporary file next to\n--out, checked against its size and sha256, and only then renamed; an existing file is replaced only with --force\nor after asking on a terminal. --omit-hidden-blocks leaves the hidden blocks out of the block fields the server's export\nroutes name (blockFields) and marks the file; the server refuses it when no chosen collection names any. An import is read and uploaded in parts of --part-bytes (default 4 MiB, below the server's body limit),\nchecked, and started; --include-broken lists the entries it imports with broken references first, and replacing stored entries (--conflict overwrite) asks first, or needs --yes without a terminal. With --omit-hidden-blocks the import drops the hidden\nblocks of the file's documents from the block fields the server's export routes name, as for a marked file. An overwrite leaves an entry\nas it is when the file lacks the hidden blocks of its stored document, unless --remove-hidden-blocks is given, and when replacing\nit deletes stored parts the site no longer declares, unless --remove-undeclared is given; the command lists both kinds first. An entry that holds such parts in the file is left out\nunless --remove-undeclared is given, which imports it without them.\nProgress goes to standard error; the summary lists the report's notes; --report writes the import's report as JSON.\nexit codes: 0 done, 1 refused, failed or an import with failed entries, 2 usage error",
  update:
    "usage: kestrel update prepare [--full-media]\n       kestrel update accept [--run <id>]\n       kestrel update rollback [--run <id>]\n       kestrel update status [--run <id>]\n       kestrel update resume [--run <id>]\n       kestrel update abort [--run <id>]\n       kestrel update cleanup [--run <id>] [--dry-run]\n\nNeeds a @michaelthielemann/kestrel-ops in the project that brings the update assistant.\n\ncommon options: --env <name>, --json, --yes, --answers <file>, --keep, --break-lock\nexit codes: 0 done, 1 a check failed, a step was refused or the run halted, 2 usage or configuration error, 3 a hard failure after the stop was rolled back automatically",
};

/** The version of the running kestrel-cli, read from its own package.json. */
export function cliVersion(): string {
  try {
    const pkg: unknown = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    return typeof pkg === "object" && pkg !== null && "version" in pkg && typeof pkg.version === "string"
      ? pkg.version
      : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

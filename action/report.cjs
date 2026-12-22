// What the steps in action.yml share to write outputs and log errors and
// reports. CommonJS, for their `node` scripts to require: package.json makes
// a .js file here an ES module.

const fs = require("fs");
const path = require("path");

const output = (name, value) => fs.appendFileSync(process.env.GITHUB_OUTPUT, name + "<<STORYSYNC_EOF\n" + value + "\nSTORYSYNC_EOF\n");

// Workflow commands end at a newline and read % as an escape.
const escape = (s) => s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");

// The report, logged with workflow commands off: it holds names from
// the project and its Storybook, and a line of one starting with ::
// would run as a command. The token that turns them back on is new
// each run, so nothing in the report can.
const logReport = (body) => {
  const token = require("crypto").randomUUID();
  console.log("::stop-commands::" + token);
  console.log(body);
  console.log("::" + token + "::");
};

const quote = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : "'" + s.replace(/'/g, "'\\''") + "'");

const wd = path.normalize(process.env.WORKING_DIRECTORY || ".").replace(/\/+$/, "") || ".";
const where = wd === "." ? "the repository root" : wd;

// Under --json the CLI reports an error on stdout, which went to `file`.
const cliError = (command, file) => {
  const text = fs.readFileSync(file, "utf8").trim();
  let message = text;
  try { message = JSON.parse(text).error || text; } catch {}
  message = escape(String(message).replace(/^Error: /, ""));
  console.log("::error::storysync " + command + " failed" + (message ? ": " + message : ". Its output is above."));
};

module.exports = { output, escape, logReport, quote, wd, where, cliError };

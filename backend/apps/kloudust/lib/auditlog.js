/**
 * Audit log. Writes one line per command that changes something to logs/audit.ndjson and db/audit.db,
 * VM commands also save the VM's size. Auditing never fails a command, its errors are only logged.
 *
 * COMMANDS uses param positions, update it if a command's params change.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const mustache = require("mustache");
const createVM = require(`${KLOUD_CONSTANTS.CMDDIR}/createVM.js`);
const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);

const READ_ONLY_COMMANDS = /^(list|get|lookup)/;
const VM_CHANGES = `(SELECT id, timestamp, message AS details,
    additional_info->>'$.org' AS org,
    additional_info->>'$.project' AS project,
    additional_info->>'$.userid' AS userid,
    additional_info->>'$.command' AS command,
    additional_info->>'$.resource' AS resource,
    additional_info->>'$.stateafter.vm' AS vms
    FROM logs WHERE level = 'info' AND vms IS NOT NULL)`;
let auditLogger, baselineMonth;

// vm: save the VM's size after it, secret: params hidden as *****, resource: param with the name (default 0),
// notify: user ID or role to email the details to once the command completes
const COMMANDS = {
    createVM:             {vm: true, secret: [7], details: "{{{params.2}}} vCPU · {{{params.3}}} MB · {{{params.4}}} GB · {{{params.6}}}"},
    resizeVM:             {vm: true, notify: KLOUD_CONSTANTS.ROLES.CLOUD_ADMIN, details: "{{{result.resize.type}}}{{^result.resize}}Resize failed{{/result.resize}}{{#result.resize.cpus}} · vCPU {{{.}}}{{/result.resize.cpus}}{{#result.resize.memory}} · memory {{{.}}} GB{{/result.resize.memory}}{{#result.resize.disk}} · disk {{{.}}} GB{{/result.resize.disk}}"},
    deleteVM:             {vm: true, details: "Deleted"},
    cloneVM:              {vm: true, resource: 1, details: "Cloned from {{{params.0}}}"},
    assignIPToVM:         {vm: true, details: "{{{params.1}}}"},
    unassignIPToVM:       {vm: true, details: "{{{params.1}}}"},
    restoreSnapshot:      {vm: true},
    liveMigrate:          {details: "Moved to {{{params.1}}}"},
    powerOpVM:            {details: "{{{params.1}}}"},
    snapshot:             {details: "{{{params.1}}} created"},
    applyFirewallRuleset: {details: "{{{params.1}}}"},
    addHost:              {secret: [4]},
    exportVM:             {secret: [3]},
    customCmd:            {secret: [0, 2], resource: 1}
};

/** Inits the module */
exports.initAsync = async _ => {
    if (auditLogger) return;
    auditLogger = require(`${CONSTANTS.LIBDIR}/log.js`).getNewLogger("audit", {logfile: `${KLOUD_CONSTANTS.LOGDIR}/audit.ndjson`, dbfile: `${KLOUD_CONSTANTS.DBDIR}/audit.db`, dblog: true});
    await saveBaseline();
}

/**
 * Writes the command's audit line. Read-only commands are skipped.
 * @param {string} command The command name
 * @param {array} params The command's params
 * @param {object} result The command's result
 */
exports.record = async (command, params, result) => {
    if (READ_ONLY_COMMANDS.test(command)) return;
    try {
        const env = KLOUD_CONSTANTS.env, rules = COMMANDS[command] || {};
        if (rules.vm) await saveBaseline();
        const maskedParams = params.map((value, i) => rules.secret?.includes(i) ? "*****" : value);
        const record = {
            org: env.org(), project: CMD_CONSTANTS.PROJECT_EXCLUDED_COMMANDS.includes(command) ? null : env.prj(),
            userid: env.userid(), role: env.role(),
            command, resource: params[rules.resource || 0], params: maskedParams,
            status: result?.result ? "completed" : "failed",
            error: result?.result ? null : (result?.err || null),
            stateafter: rules.vm ? await getVMState(command, params) : null
        };
        const details = rules.details ? mustache.render(rules.details, {params: maskedParams, result}) : "";
        auditLogger[result?.result ? "info" : "error"](details, undefined, record);
        if (rules.notify && result?.result) BLACKBOARD.publish(KLOUD_CONSTANTS.NOTIFY_EVENT_KEY,
            {notify: rules.notify, message: details, record}, {[BLACKBOARD.LOCAL_ONLY]: true});
    } catch (err) { KLOUD_CONSTANTS.LOGERROR(`Audit failed for ${command}: ${err}`); }
}

/**
 * Returns a page of the completed VM changes, newest first.
 * @param {object} filters {org, project, operation, from, to, limit, offset}, org, project and operation are empty for all
 * @return Array of changes, or false on error
 */
exports.getVMChanges = filters => query(`SELECT timestamp, org, project, resource, command, details, userid FROM ${VM_CHANGES}
    WHERE timestamp BETWEEN :from AND :to AND command != 'baseline'
    AND :org IN ('', org) AND :project IN ('', project) AND :operation IN ('', command)
    ORDER BY timestamp DESC, id DESC LIMIT :limit OFFSET :offset`, filters);

/** @return The number of completed VM changes between from and to as [{org, project, command, count}], or false on error */
exports.countVMChanges = (from, to) => query(`SELECT org, project, command, count(*) AS count FROM ${VM_CHANGES}
    WHERE timestamp BETWEEN ? AND ? AND command != 'baseline' GROUP BY org, project, command`, [from, to]);

/**
 * Returns the VM sizes saved from the last baseline before from, till to.
 * @return Array of {timestamp, command, vms}, oldest first, or false on error
 */
exports.getVMSizes = async (from, to) => {
    const baseline = await getLastBaseline(from);
    return baseline && query(`SELECT timestamp, command, vms FROM ${VM_CHANGES} WHERE timestamp BETWEEN ? AND ? ORDER BY timestamp, id`,
        [baseline.timestamp, to]);
}

/** @return The last baseline before the given time, its timestamp is 0 if there is none, or false on error */
async function getLastBaseline(time) {
    const baselines = await query(`SELECT timestamp FROM ${VM_CHANGES} WHERE command = 'baseline' AND timestamp <= ?
        ORDER BY timestamp DESC LIMIT 1`, [time]);
    return baselines && (baselines[0] || {timestamp: 0});
}

/** Saves every VM's size once a month, so the full log is not needed to know a VM's size */
async function saveBaseline() {
    const month = Date.parse(new Date().toISOString().slice(0, 7));
    if (baselineMonth == month) return;

    const baseline = await getLastBaseline(Date.now());
    if (!baseline) return;
    if (baseline.timestamp < month) {
        const vms = await dbAbstractor.listAllVMs(); if (!vms) return;
        auditLogger.info("", undefined, {command: "baseline", stateafter: {vm: Object.fromEntries(vms.map(vm => [vm.id, getSize(vm, vm.project)]))}});
    }
    baselineMonth = month;
}

/** Each VM's size after the command, keyed by VM id, null if the VM is gone (e.g. deleted). */
async function getVMState(command, params) {
    const isClone = command == "cloneVM", project = (isClone && params[3]) || KLOUD_CONSTANTS.env.prj();
    const vmNames = isClone ? Array.from({length: parseInt(params[2]) || 1}, (_, i) => i ? `${params[1]}${i+1}` : params[1]) : [params[0]];

    const vms = {};
    for (const vmName of vmNames.filter(name => name)) {
        const name = createVM.resolveVMName(vmName, project), vm = await dbAbstractor.getVM(name, project);
        vms[vm?.id || `${KLOUD_CONSTANTS.env.org()}_${project}_${name}`] = vm ? getSize(vm, project) : null;
    }
    return {vm: vms};
}

const getSize = (vm, project) => ({org: vm.org, name: vm.name_raw, project, cpus: vm.cpus, memory: vm.memory, disk: vm.disk, ips: vm.ips, hostname: vm.hostname});

const query = (sql, params) => new Promise(resolve => auditLogger.getLogContents((err, rows) => {
    if (err) KLOUD_CONSTANTS.LOGERROR(`Unable to read the audit log: ${err}`);
    resolve(rows || false);
}, {sql, params}));

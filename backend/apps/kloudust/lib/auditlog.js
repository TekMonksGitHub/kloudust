/**
 * Audit log. Writes one line per command that changes something, conf/auditlog.json has what is logged for each.
 * Auditing never fails a command, its errors are only logged.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const mustache = require("mustache");
const auditconf = require(`${KLOUD_CONSTANTS.CONFDIR}/auditlog.json`);
const createVM = require(`${KLOUD_CONSTANTS.CMDDIR}/createVM.js`);
const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);

const READ_ONLY_COMMANDS = /^(list|get|lookup)/;
let auditLogger, baselineMonth;

/** Inits the module */
exports.initAsync = async _ => {
    if (auditLogger) return;
    auditLogger = require(`${CONSTANTS.LIBDIR}/log.js`).getNewLogger("audit", true, `${KLOUD_CONSTANTS.LOGDIR}/${auditconf.logfile}`);
    await _saveBaseline();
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
        const env = KLOUD_CONSTANTS.env, rules = auditconf.commands[command] || {};
        if (rules.state == "vminfo") await _saveBaseline();
        const maskedParams = params.map((value, i) => rules.secret?.includes(i) ? "*****" : value);
        const record = {
            org: env.org(), project: CMD_CONSTANTS.PROJECT_EXCLUDED_COMMANDS.includes(command) ? null : env.prj(),
            userid: env.userid(), role: env.role(),
            command, resource: params[rules.resource || 0], params: maskedParams,
            status: result?.result ? "completed" : "failed",
            error: result?.result ? null : (result?.err || null),
            stateafter: rules.state == "vminfo" ? await _getVMState(command, params) : rules.state ? await dbAbstractor.getAuditState(rules.state, createVM.resolveVMName(params[0])) : null
        };
        const details = rules.details ? mustache.render(rules.details, {...record, result, state: record.stateafter, vms: Object.values(record.stateafter?.vminfo || {}).filter(vm => vm)}) : "";
        auditLogger[result?.result ? "info" : "error"](details, undefined, record);
    } catch (err) { KLOUD_CONSTANTS.LOGERROR(`Audit failed for ${command}: ${err}`); }
}

/** @return The last baseline before the given time, its timestamp is 0 if there is none, or false on error */
async function _getLastBaseline(time) {
    const baselines = await exports.query(`SELECT timestamp FROM logs WHERE additional_info->>'$.command' = 'baseline' AND timestamp <= ?
        ORDER BY timestamp DESC LIMIT 1`, [time]);
    return baselines && (baselines[0] || {timestamp: 0});
}

/** Saves every VM's size once a month, so the full log is not needed to know a VM's size */
async function _saveBaseline() {
    const month = Date.parse(new Date().toISOString().slice(0, 7));
    if (baselineMonth == month) return;

    const baseline = await _getLastBaseline(Date.now());
    if (!baseline) return;
    if (baseline.timestamp < month) {
        const vms = await dbAbstractor.listAllVMs(); if (!vms) return;
        auditLogger.info("", undefined, {command: "baseline", stateafter: {vminfo: Object.fromEntries(vms.map(vm => [vm.id, _getSize(vm, vm.project)]))}});
    }
    baselineMonth = month;
}

/** Each VM's size after the command, keyed by VM id, null if the VM is gone (e.g. deleted). */
async function _getVMState(command, params) {
    const isClone = command == "cloneVM", project = (isClone && params[3]) || KLOUD_CONSTANTS.env.prj();
    const vmNames = isClone ? Array.from({length: parseInt(params[2]) || 1}, (_, i) => i ? `${params[1]}${i+1}` : params[1]) : [params[0]];

    const vms = {};
    for (const vmName of vmNames.filter(name => name)) {
        const name = createVM.resolveVMName(vmName, project), vm = await dbAbstractor.getVM(name, project);
        vms[vm?.id || `${KLOUD_CONSTANTS.env.org()}_${project}_${name}`] = vm ? _getSize(vm, project) : null;
    }
    return {vminfo: vms};
}

const _getSize = (vm, project) => ({...vm, name: vm.name_raw, project, creationcmd: undefined, disks: undefined});    // creationcmd can have passwords

/** Runs the SQL on the audit log's DB. @return The rows, or false on error */
exports.query = (sql, params) => new Promise(resolve => auditLogger.getLogContents((err, rows) => {
    if (err) KLOUD_CONSTANTS.LOGERROR(`Unable to read the audit log: ${err}`);
    resolve(rows || false);
}, {sql, params}));

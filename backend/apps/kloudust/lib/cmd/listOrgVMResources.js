/**
 * listOrgVMResources.js - Lists the resources and hours each VM used between two dates.
 *
 * Params - 0 - org, empty for all orgs (only cloud admins can select it), 1 - project, empty for all,
 *  2 - from and 3 - to in epoch ms, 4 - page, from 0, 5 - page size, empty for every row
 *
 * Each row has the VM's last size and its hours. Without a page size it also has its periods, one per change.
 * Hours count while the VM exists, whatever its power state.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const roleman = require(`${KLOUD_CONSTANTS.LIBDIR}/roleenforcer.js`);
const auditlog = require(`${KLOUD_CONSTANTS.LIBDIR}/auditlog.js`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);

const GB = 1073741824, HOUR = 3600000, HOUR_KEYS = ["vcpuhours", "memoryhours", "diskhours", "iphours"];

/**
 * Lists the VM resources
 * @param {array} params The incoming params, as documented above
 */
module.exports.exec = async function(params) {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_usage)) {params.consoleHandlers.LOGUNAUTH(); return CMD_CONSTANTS.FALSE_RESULT();}

    const [org_raw="", project="", from_raw, to_raw, page_raw, pagesize_raw] = [...params];
    const isCloudAdmin = roleman.isCloudAdminLoggedIn(), org = isCloudAdmin ? org_raw : roleman.getCurrentOrg();
    const from = parseInt(from_raw) || 0, to = Math.min(parseInt(to_raw) || Date.now(), Date.now());

    const sizes = await auditlog.getVMSizes(from, to);
    if (!sizes) {const err = "Error reading the audit log"; params.consoleHandlers.LOGERROR(err); return CMD_CONSTANTS.FALSE_RESULT(err);}

    const history = {};     // VM id -> its sizes over time
    for (const {timestamp, command, vms} of sizes) for (const [id, vm] of Object.entries(JSON.parse(vms)))
        if (command != "baseline" || !history[id]) (history[id] ||= []).push({timestamp, command, vm});

    const vmRows = {};
    for (const [id, changes] of Object.entries(history)) for (const [i, {timestamp, command, vm}] of changes.entries()) {
        const starts = Math.max(timestamp, from), ends = changes[i+1]?.timestamp || to;
        if (!vm || ends <= starts || !(isCloudAdmin || vm.org == org)) continue;    // vm is null once deleted

        const period = getPeriod(vm, command, starts, ends);
        const row = vmRows[id] ||= {activefrom: starts, vcpuhours: 0, memoryhours: 0, diskhours: 0, iphours: 0, resizes: 0, periods: []};
        Object.assign(row, {org: vm.org, project: vm.project || "", vm: vm.name, cpus: period.cpus, memory: period.memory, disk: period.disk, activeto: ends});
        for (const key of HOUR_KEYS) row[key] = round(row[key] + period[key]);
        if (command == "resizeVM" && timestamp >= from) row.resizes++;
        row.periods.push(period);
    }

    const allowed = Object.values(vmRows);
    const inOrg = allowed.filter(vm => !org || vm.org == org);
    const vms = inOrg.filter(vm => !project || vm.project == project)
        .sort((a, b) => a.org.localeCompare(b.org) || a.project.localeCompare(b.project) || a.vm.localeCompare(b.vm));

    const totals = {vms: vms.length}; for (const key of [...HOUR_KEYS, "resizes"]) totals[key] = sum(vms, key);
    const filters = {orgs: distinct([org, ...allowed.map(vm => vm.org)]), projects: org ? distinct(inOrg.map(vm => vm.project)) : []};

    const page = parseInt(page_raw) || 0, pagesize = parseInt(pagesize_raw) || vms.length;
    const rows = vms.slice(page * pagesize, (page + 1) * pagesize);
    if (pagesize_raw) for (const row of rows) delete row.periods;

    const out = `${vms.length} VMs found.`;
    return {result: true, stdout: out, out, err: "", stderr: "", rows, page, pagesize, totalrows: vms.length, totals, filters};
}

function getPeriod(size, command, from, to) {
    const cpus = size.cpus, memory = round(size.memory / GB), disk = round(size.disk / GB),
        ips = (size.ips || "").split(",").filter(ip => ip.trim()).length, hours = round((to - from) / HOUR);
    return {from, to, startedby: command, cpus, memory, disk, ips, hours,
        vcpuhours: round(cpus * hours), memoryhours: round(memory * hours), diskhours: round(disk * hours), iphours: round(ips * hours)};
}

const sum = (items, key) => round(items.reduce((sum, item) => sum + item[key], 0));

const round = value => +value.toFixed(2);

const distinct = values => [...new Set(values.filter(value => value))].sort();

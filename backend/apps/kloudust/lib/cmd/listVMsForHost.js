/** 
 * listVMs.js - Lists the host VMs - either all or running (default)
 * 
 * Params - 0 - The host name - if not specified then cloudadmin can lookup all VMs, 
 *  1 - comma seperated list of VM types, if skipped then regular VMs are returned, or "*" for all VM types 
 *  2 - if set to verifyhost, reconciles VM presence between the host and DB
 * 
 * (C) 2020 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const roleman = require(`${KLOUD_CONSTANTS.LIBDIR}/roleenforcer.js`);
const createVM = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/createVM.js`);
const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);
const {xforge} = require(`${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/xforge`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);
const getVMReadiness = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/getVMReadiness.js`);
const deleteVMVnet = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/deleteVMVnet.js`);

/**
 * Lists the host VMs - either all or running (default)
 * @param {array} params The incoming params - must be - type (centos8 only for now), ip, user id, password, ssh hostkey, [all|running] optional param, defaults to running
 */
module.exports.exec = async function(params) {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_cloud_resource)) {
        params.consoleHandlers.LOGUNAUTH(); return CMD_CONSTANTS.FALSE_RESULT(); }
    const [hostname, vmtypes_raw, verifyhost] = [...params];
    const vmtypes = vmtypes_raw ? vmtypes_raw.split(",") : [createVM.VM_TYPE_VM];

    const hostInfo = hostname?await dbAbstractor.getHostEntry(hostname):null; 
    if (hostname && (!hostInfo)) { const error = "Bad hostname or host not found"; 
        params.consoleHandlers.LOGERROR(error); return CMD_CONSTANTS.FALSE_RESULT(error); }
    if (hostname) await dbAbstractor.auditHostAction(hostname, "list_vms", KLOUD_CONSTANTS.env.userid());
    let vms = await dbAbstractor.listVMsForCloudAdmin(vmtypes, hostname);
    let vms_ret = []; if (vms) for (const vm of vms) vms_ret.push(getVMReadiness.addPowerStateInfo({...vm, creationcmd: undefined}));

    let out = "VM information from the database follows.";
    for (const vm of vms_ret) out += "\n"+JSON.stringify(vm);

    if (hostInfo && verifyhost && verifyhost.trim().toLowerCase() == "verifyhost") {
        out += "\n"+"VM information from the specific host follows.";
        const xforgeArgs = {
            colors: KLOUD_CONSTANTS.COLORED_OUT, 
            file: `${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/samples/remoteCmd.xf.js`,
            console: params.consoleHandlers,
            other: [
                hostInfo.hostaddress, hostInfo.rootid, hostInfo.rootpw, hostInfo.hostkey, hostInfo.port,
                `${KLOUD_CONSTANTS.LIBDIR}/cmd/scripts/listVMs.sh`
            ]
        }
        const xforgeResults = await xforge(xforgeArgs);
        if (!xforgeResults.result) {
            const hostError = xforgeResults.err||xforgeResults.stderr||"Host is unreachable.";
            params.consoleHandlers.LOGWARN(`Unable to verify host ${hostname}: ${hostError}. Showing last-known database inventory.`);
            out += `\nUnable to verify host ${hostname}; showing last-known database inventory.\n${xforgeResults.stdout||hostError}`;
            return {...xforgeResults, result: true, err: "", out, stdout: out, vms: vms_ret,
                host_unreachable: true, host_error: hostError};
        }

        const hostVMNames = _getHostVMNames(xforgeResults.stdout, params.consoleHandlers);
        if (!hostVMNames) return CMD_CONSTANTS.FALSE_RESULT("Unable to parse VM inventory from host; database was not changed.", out);

        const hostVMNamesLower = new Set(hostVMNames.map(name => name.toLowerCase()));
        const dbVMNamesLower = new Set((vms||[]).map(vm => vm.name.toLowerCase()));
        let removed = 0, added = 0;

        for (const vm of vms||[]) if (!hostVMNamesLower.has(vm.name.toLowerCase())) {
            if (!await deleteVMVnet.deleteResourceRelationshipForAllVNets(vm.name, deleteVMVnet.VNET_VM_RELATION) ||
                    !await dbAbstractor.deleteVM(vm.name, _projectFromVM(vm), vm.org)) {
                const error = `Unable to remove stale VM ${vm.name} from the database.`;
                params.consoleHandlers.LOGERROR(error); return CMD_CONSTANTS.FALSE_RESULT(error, out);
            }
            removed++;
        }

        for (const hostVMName of hostVMNames) if (!dbVMNamesLower.has(hostVMName.toLowerCase())) {
            const ownership = _ownershipFromVMName(hostVMName);
            const resources = await _getHostVMResources(hostVMName, hostInfo, params.consoleHandlers);
            if (!resources) {
                const error = `Unable to read resources for host VM ${hostVMName}; it was not added to the database.`;
                params.consoleHandlers.LOGERROR(error); return CMD_CONSTANTS.FALSE_RESULT(error, out);
            }
            if (!await dbAbstractor.addOrUpdateVMToDB(hostVMName, "Recovered during host verification", hostname,
                    hostInfo.processorarchitecture, "unknown", resources.cpus, resources.memory,
                    [{diskname: createVM.DEFAULT_DISK, size: resources.disk}], "host verification", ownership.name_raw,
                    vmtypes[0] == "*" ? createVM.VM_TYPE_VM : vmtypes[0], "", ownership.project, ownership.org)) {
                const error = `Unable to add host VM ${hostVMName} to the database.`;
                params.consoleHandlers.LOGERROR(error); return CMD_CONSTANTS.FALSE_RESULT(error, out);
            }
            added++;
        }

        vms = await dbAbstractor.listVMsForCloudAdmin(vmtypes, hostname);
        vms_ret = (vms||[]).filter(vm => hostVMNamesLower.has(vm.name.toLowerCase())).map(vm =>
            getVMReadiness.addPowerStateInfo({...vm, creationcmd: undefined}));
        out += `\nHost verification synchronized the database: ${added} VM(s) added, ${removed} stale VM(s) removed.\n${xforgeResults.stdout}`;
        return {...xforgeResults, out, stdout: out, vms: vms_ret};
    } else return {result: true, out, stdout: out, err: "", stderr: "", vms: vms_ret};
}

function _getHostVMNames(stdout, consoleHandlers) {
    const lines = (stdout||"").split("\n"), names = [];
    for (const line of lines) {
        const match = line.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "").match(/^\s*(?:-|\d+)\s+(\S+)\s+/);
        if (match) names.push(match[1]);
    }
    if (!names.length && !/\bId\s+Name\s+State\b/i.test(stdout||"")) {
        consoleHandlers.LOGERROR("Host VM inventory was not returned."); return null;
    }
    return names;
}

function _projectFromVM(vm) { return vm.projectid.replace(new RegExp(`_${vm.org}$`, "i"), ""); }

function _ownershipFromVMName(name) {
    const parts = name.split("_");
    if (parts.length >= 3) return {name_raw: parts.slice(0, -2).join(" "), org: parts.at(-2), project: parts.at(-1)};
    return {name_raw: name, org: KLOUD_CONSTANTS.env.org(), project: KLOUD_CONSTANTS.env.prj()};
}

async function _getHostVMResources(vmName, hostInfo, consoleHandlers) {
    const results = await xforge({
        colors: KLOUD_CONSTANTS.COLORED_OUT,
        file: `${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/samples/remoteCmd.xf.js`,
        console: consoleHandlers,
        other: [
            hostInfo.hostaddress, hostInfo.rootid, hostInfo.rootpw, hostInfo.hostkey, hostInfo.port,
            `${KLOUD_CONSTANTS.LIBDIR}/cmd/scripts/getVMResources.sh`, vmName
        ]
    });
    if (!results.result) return null;
    const values = Object.fromEntries((results.stdout||"").split("\n").flatMap(line => {
        const match = line.match(/^KLOUDUST_VM_(CPUS|MEMORY|DISK)=(\d+)$/);
        return match ? [[match[1].toLowerCase(), Number(match[2])]] : [];
    }));
    return Number.isSafeInteger(values.cpus) && Number.isSafeInteger(values.memory) && Number.isSafeInteger(values.disk)
        ? values : null;
}


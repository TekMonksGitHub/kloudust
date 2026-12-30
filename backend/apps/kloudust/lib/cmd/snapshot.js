/** 
 * snapshot.js - Snapshots a VM, live snapshots are supported
 * 
 * Params - 0 - VM name, 1 - snapshot name, if skipped a default is picked
 * 
 * (C) 2020 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const roleman = require(`${KLOUD_CONSTANTS.LIBDIR}/roleenforcer.js`);
const createVM = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/createVM.js`);
const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);
const {xforge} = require(`${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/xforge`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);

/**
 * Snapshots a VM
 * @param {array} params The incoming params - must be VM name, Snapshot name
 */
module.exports.exec = async function(params) {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {params.consoleHandlers.LOGUNAUTH(); return CMD_CONSTANTS.FALSE_RESULT();}

    const [vm_name_raw, snapshot_name_in] = [...params]; 
    const vm_name = createVM.resolveVMName(vm_name_raw), snapshot_name = snapshot_name_in?.trim()||`snapshot_${Date.now()}`;
    if (!/^[\w-]+$/.test(snapshot_name)) {
        const error = "Snapshot name can only contain letters, numbers, _ and -"; params.consoleHandlers.LOGERROR(error); return CMD_CONSTANTS.FALSE_RESULT(error); }

    const vm = await dbAbstractor.getVM(vm_name);
    if (!vm) {params.consoleHandlers.LOGERROR("Bad VM name or VM not found"); return CMD_CONSTANTS.FALSE_RESULT();}
    
    const hostInfo = await dbAbstractor.getHostEntry(vm.hostname); 
    if (!hostInfo) {params.consoleHandlers.LOGERROR("Bad hostname or host not found"); return CMD_CONSTANTS.FALSE_RESULT();}

    const xforgeArgs = {
        colors: KLOUD_CONSTANTS.COLORED_OUT, 
        file: `${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/samples/remoteCmd.xf.js`,
        console: params.consoleHandlers,
        other: [
            hostInfo.hostaddress, hostInfo.rootid, hostInfo.rootpw, hostInfo.hostkey, hostInfo.port,
            `${KLOUD_CONSTANTS.LIBDIR}/cmd/scripts/snapshot.sh`,
            vm_name, snapshot_name
        ]
    }

    const results = await xforge(xforgeArgs);
    if (results.result) {
        const disks = JSON.stringify(vm.disks.filter(disk => disk.attached !== false));
        if (await dbAbstractor.addOrUpdateSnapshot(vm_name, snapshot_name, disks))
            return CMD_CONSTANTS.RESULT_WITH_METADATA(results, `Snapshot ${snapshot_name} created for VM ${vm_name_raw}`);
        else {params.consoleHandlers.LOGERROR("DB failed"); return {...results, result: false};}
    } else return results;
}
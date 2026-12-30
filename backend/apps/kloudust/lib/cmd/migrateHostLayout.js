/**
 * migrateHostLayout.js - Moves a host from the old folder layout (/kloudust/disks, /kloudust/system and so on)
 * to the new one: VM data in /kloudust/shared, host-only files in /kloudust/local. Run it on every host right
 * after upgrading Kloudust, commands for a host fail until it has run there. Running VMs keep running, their
 * disks are moved live. Safe to run again, it changes nothing on a host already migrated.
 *
 * Params - 0 - Host name
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const roleman = require(`${KLOUD_CONSTANTS.LIBDIR}/roleenforcer.js`);
const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);
const {xforge} = require(`${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/xforge`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);

/**
 * Moves the host to the new folder layout
 * @param {array} params The incoming params - must be the host name
 */
module.exports.exec = async function(params) {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_cloud_resource)) {params.consoleHandlers.LOGUNAUTH(); return CMD_CONSTANTS.FALSE_RESULT();}

    const hostname = params[0], hostInfo = await dbAbstractor.getHostEntry(hostname);
    if (!hostInfo) {params.consoleHandlers.LOGERROR("Bad hostname or host not found"); return CMD_CONSTANTS.FALSE_RESULT();}

    const xforgeArgs = {
        colors: KLOUD_CONSTANTS.COLORED_OUT,
        file: `${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/samples/remoteCmd.xf.js`,
        console: params.consoleHandlers,
        other: [
            hostInfo.hostaddress, hostInfo.rootid, hostInfo.rootpw, hostInfo.hostkey, hostInfo.port,
            `${KLOUD_CONSTANTS.LIBDIR}/cmd/scripts/migrateHostLayout.sh`
        ]
    }

    const result = await xforge(xforgeArgs);
    return CMD_CONSTANTS.RESULT_WITH_METADATA(result, `Host ${hostname} migrated to the new layout`);
}

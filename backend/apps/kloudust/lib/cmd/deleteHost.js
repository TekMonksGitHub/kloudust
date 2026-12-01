/** 
 * deleteHost.js - Removes the gives host as a Kloudust hypervisor from the catalog
 * 
 * Params - 0 - hostname, 1 - migrate VMs before cleaning the host
 * 
 * (C) 2020 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const roleman = require(`${KLOUD_CONSTANTS.LIBDIR}/roleenforcer.js`);
const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);
const evictHost = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/evictHost.js`);
const {xforge} = require(`${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/xforge`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);

 /**
  * Removes the given host as a Kloudust hypervisor
  * @param {array} params The incoming params - hostname and migrateVMs
  */
 module.exports.exec = async params => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_cloud_resource)) {
        params.consoleHandlers.LOGUNAUTH(); return CMD_CONSTANTS.FALSE_RESULT();}
    const [hostname, migrateVMs="true"] = [...params];
    if (migrateVMs !== "true" && migrateVMs !== "false")
        return CMD_CONSTANTS.FALSE_RESULT("migrateVMs must be true or false");

    const evictParams = [hostname, true, migrateVMs]; evictParams.consoleHandlers = params.consoleHandlers;
    const evictionResult = await evictHost.exec(evictParams);
    if (!evictionResult.result) return evictionResult;

    const hostInfo = await dbAbstractor.getHostEntry(hostname); 
    if (!hostInfo) {
        params.consoleHandlers.LOGERROR(`Bad hostname ${hostname} or host not found`);
        return CMD_CONSTANTS.FALSE_RESULT();
    }

    const result = {result: await dbAbstractor.deleteHostFromDB(hostname), err: "", out: ""};
    if (!result.result) return result;
    params.consoleHandlers.LOGWARN(`Host ${hostname} has been deleted from Kloudust cloud.`);
    params.consoleHandlers.LOGWARN(`Host ${hostname} machine is being cleaned.`);

    const xforgeArgs = {
        colors: KLOUD_CONSTANTS.COLORED_OUT,
        console: params.consoleHandlers,
        file: `${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/samples/remoteCmd.xf.js`,
        other: [
            hostInfo.hostaddress, hostInfo.rootid, hostInfo.rootpw, hostInfo.hostkey, hostInfo.port,
            `${KLOUD_CONSTANTS.LIBDIR}/cmd/scripts/deleteHost.sh`, migrateVMs
        ]
    }
    const cleanupResult = await xforge(xforgeArgs);
    if (!cleanupResult.result) return cleanupResult;

    return result;  // as long as it is gone from our DB, the result is positive
}
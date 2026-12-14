/**
 * listSharedStorages.js - Lists the shared storages added to the cloud, without their login details.
 *
 * Params - none
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */
const roleman = require(`${KLOUD_CONSTANTS.LIBDIR}/roleenforcer.js`);
const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);

/**
 * Lists the shared storages
 * @param {array} params The incoming params, none are used
 */
module.exports.exec = async function(params) {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_cloud_resource)) {params.consoleHandlers.LOGUNAUTH(); return CMD_CONSTANTS.FALSE_RESULT();}

    const storages = await dbAbstractor.getSharedStorages();
    if (!storages) {
        const error = "Unable to read the shared storages from the database.";
        params.consoleHandlers.LOGERROR(error); return CMD_CONSTANTS.FALSE_RESULT(error);
    }

    const out = `Shared storages follow\n${JSON.stringify(storages)}`;
    params.consoleHandlers.LOGINFO(out);
    return {result: true, err: "", out, stdout: out, storages};
}

/**
 * addSharedStorage.js - Adds a shared storage (NAS or iSCSI SAN) to the cloud, nothing is mounted yet.
 *                       Hosts are then added to it by its ID, see addHostStorage.js, so its details
 *                       are entered only once. A cloud can have many shared storages.
 *
 * Params - 0 - storage type (nfs, cifs or iscsi), 1 - storage server IP or DNS,
 *  2 - NFS export path, CIFS share name or iSCSI target IQN, 3 - CIFS user ID or iSCSI CHAP user ID,
 *  4 - CIFS or iSCSI CHAP password
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */
const kdutils = require(`${KLOUD_CONSTANTS.LIBDIR}/utils.js`);
const roleman = require(`${KLOUD_CONSTANTS.LIBDIR}/roleenforcer.js`);
const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);

/**
 * Adds the shared storage to the cloud
 * @param {array} params The incoming params, see above
 */
module.exports.exec = async function(params) {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_cloud_resource)) {params.consoleHandlers.LOGUNAUTH(); return CMD_CONSTANTS.FALSE_RESULT();}
    const _error = error => {params.consoleHandlers.LOGERROR(error); return CMD_CONSTANTS.FALSE_RESULT(error);}

    const [type, address, path, userid, password] = [...params];
    const storage = {type: (type||"").trim().toLowerCase(), address: (address||"").trim(), path: (path||"").trim(),
        userid: (userid||"").trim(), password: password||""};
    const error = _validateStorage(storage);
    if (error) return _error(error);

    const existingID = await dbAbstractor.getSharedStorageID(storage.type, storage.address, storage.path);
    if (existingID) return _error(`This storage was already added as ${existingID}.`);

    const id = kdutils.nanoid("s");
    if (!await dbAbstractor.addSharedStorageToDB(id, storage.type, storage.address, storage.path, storage.userid, storage.password))
        return _error("Database error in adding the shared storage.");

    const out = `Shared storage added as ${id}, add it to hosts with Add shared storage to host.`;
    params.consoleHandlers.LOGINFO(out);
    return {result: true, err: "", out, stdout: out, storageid: id, metadata: `Shared storage ${id} added with type ${storage.type}, address ${storage.address}, path ${storage.path}`};
}

/**
 * Validates the storage details, they end up inside a shell script on the host so only safe characters are allowed.
 * The password is passed base64 encoded, so it can contain anything.
 * @return An error message, or undefined if the storage is valid
 */
function _validateStorage({type, address, path, userid}) {
    if (!["nfs", "cifs", "iscsi"].includes(type)) return "Storage type must be nfs, cifs or iscsi.";
    if (!/^[A-Za-z0-9.\-]+$/.test(address)) return "Bad storage server address, use an IPv4 address or a DNS name.";
    if (type == "iscsi" ? !/^(iqn|eui|naa)\.[A-Za-z0-9.:\-]+$/.test(path) : !/^[A-Za-z0-9._\/\-]+$/.test(path))
        return "Bad storage path, share name or iSCSI target IQN.";
    if (type == "cifs" && !/^[A-Za-z0-9._@\-]+$/.test(userid)) return "CIFS storage needs a valid user ID.";
    if (type == "iscsi" && userid && !/^[A-Za-z0-9._@\-]+$/.test(userid)) return "Bad iSCSI CHAP user ID.";
}

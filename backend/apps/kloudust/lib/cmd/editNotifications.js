/**
 * Creates, updates or deletes command completion notification settings.
 *
 * Params - 0 - action (save or delete), 1 - id, 2 - org, 3 - commands, 4 - roles, 5 - users.
 * Multi-select values are passed as arrays by the form runner.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const roleman = require(`${KLOUD_CONSTANTS.LIBDIR}/roleenforcer.js`);
const fs = require("fs");
const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);
const kdutils = require(`${KLOUD_CONSTANTS.LIBDIR}/utils.js`);

module.exports.exec = async function(params) {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_org)) {params.consoleHandlers.LOGUNAUTH(); return CMD_CONSTANTS.FALSE_RESULT();}

    const [action, idRaw, orgRaw, commandsRaw, rolesRaw, usersRaw] = [...params];
    const org = roleman.getNormalizedOrg(orgRaw);
    if (action == "delete") return _delete(idRaw, org, params);
    if (action != "save") return _error("Invalid notification action.", params);
    if (!org || (org == "*" && !roleman.isCloudAdminLoggedIn())) return _error("Invalid notification organization.", params);

    const commands = _array(commandsRaw), roles = _array(rolesRaw), users = _array(usersRaw);
    if (!commands.length || (!roles.length && !users.length)) return _error("Choose at least one command and recipient.", params);
    if (!commands.every(command => /^[A-Za-z0-9]+$/.test(command)) ||
            !commands.every(command => fs.existsSync(`${KLOUD_CONSTANTS.CMDDIR}/${command}.js`)) ||
            commands.some(command => ["cmdconstants", "editNotifications", "listNotifications"].includes(command)) ||
            !roles.every(role => Object.values(KLOUD_CONSTANTS.ROLES).includes(role))) return _error("Invalid command or role.", params);
    if (!roleman.isCloudAdminLoggedIn() && roles.includes(KLOUD_CONSTANTS.ROLES.CLOUD_ADMIN))
        return _error("Org admins cannot notify cloud admins.", params);

    const visibleUsers = await dbAbstractor.listUsers();
    const selectedUsers = users.map(id => visibleUsers?.find(user => user.id.toLowerCase() == id.toLowerCase() &&
        (org == "*" || user.org.toLowerCase() == org.toLowerCase())));
    if (!visibleUsers || selectedUsers.includes(undefined)) return _error("Every selected user must belong to the selected org.", params);
    if (!roleman.isCloudAdminLoggedIn() && selectedUsers.some(user => user.role == KLOUD_CONSTANTS.ROLES.CLOUD_ADMIN))
        return _error("Org admins cannot notify cloud admins.", params);

    const id = idRaw || kdutils.nanoid("notification_");
    const saved = await dbAbstractor.saveNotification({id, org, commands, roles, users: selectedUsers.map(user => user.id),
        createdby: roleman.getCurrentuser()});
    if (!saved) return _error("Unable to save notification setting.", params);
    return {result: true, err: "", out: "Notification setting saved.", id};
}

async function _delete(id, org, params) {
    if (!id || !org) return _error("Notification ID and organization are needed.", params);
    if (!await dbAbstractor.deleteNotification(id, org)) return _error("Unable to delete notification setting.", params);
    return {result: true, err: "", out: "Notification setting deleted."};
}

function _array(value) {
    const values = Array.isArray(value) ? value : value ? [value] : [];
    return values.flatMap(item => item.split(",")).map(item => item.trim()).filter(Boolean);
}
function _error(err, params) {params.consoleHandlers.LOGERROR(err); return CMD_CONSTANTS.FALSE_RESULT(err);}

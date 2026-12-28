/**
 * Lists notification settings and their form options.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const fs = require("fs");
const path = require("path");
const roleman = require(`${KLOUD_CONSTANTS.LIBDIR}/roleenforcer.js`);
const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);

module.exports.exec = async function(params) {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_org)) {params.consoleHandlers.LOGUNAUTH(); return CMD_CONSTANTS.FALSE_RESULT();}

    const [notifications, users] = await Promise.all([dbAbstractor.listNotifications(), dbAbstractor.listUsers()]);
    if (!notifications || !users) {const err = "Unable to list notification settings."; params.consoleHandlers.LOGERROR(err); return CMD_CONSTANTS.FALSE_RESULT(err);}

    const orgs = [...new Set(users.map(user => user.org))];
    const commands = fs.readdirSync(KLOUD_CONSTANTS.CMDDIR).filter(file => file.endsWith(".js"))
        .map(file => path.basename(file, ".js")).filter(command => !["cmdconstants", "editNotifications", "listNotifications"].includes(command))
        .sort().map(command => ({value: command, label: command}));
    return {result: true, err: "", out: "", notifications, users, orgs, commands};
}

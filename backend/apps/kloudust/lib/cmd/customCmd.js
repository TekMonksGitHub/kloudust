/** 
 * customCmd.js - Runs a custom command on the DB or host.
 * Only cloud admins can run this.
 * 
 * Params - 0 - sql, the SQL to run, 1 - hostname - the hostname to run on, 
 * 2 - cmd - the command to run on the host
 * 
 * (C) 2020 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const os = require("os");
const path = require("path");
const fspromises = require("fs").promises;
const roleman = require(`${KLOUD_CONSTANTS.LIBDIR}/roleenforcer.js`);
const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);
const {xforge} = require(`${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/xforge`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);

/**
 * Runs a custom command (script) on the host with given params
 * @param {array} params The incoming params - must be - hostname, script path, additional params for the script
 */
module.exports.exec = async function(params) {
    if (!roleman.isCloudAdminLoggedIn()) {params.consoleHandlers.LOGUNAUTH(); return CMD_CONSTANTS.FALSE_RESULT();}

    const paramsQuoted = []; for (const param of params) paramsQuoted.push(`"${param}"`);
    params.consoleHandlers.LOGWARN(`Warning!!! Custom command is being run by user ${KLOUD_CONSTANTS.env.userid()}. The command is ${["customCmd", ...paramsQuoted].join(" ")}`);

    const [sql, hostname, cmd, workingDirectory] = [...params];
    let out = "", resultSQL;
    if (sql.trim() != "") {
        resultSQL = await dbAbstractor.runSQL(sql.trim());
        if (!resultSQL) {const err = "DB SQL failed: "+sql; params.consoleHandlers.LOGERROR(err); return CMD_CONSTANTS.FALSE_RESULT(err);}
        out += "Database output follows\n"+JSON.stringify(resultSQL);
    }

    if (hostname && cmd) {
        const hostInfo = await dbAbstractor.getHostEntry(hostname); 
        if (!hostInfo) {const err = "Bad hostname or host not found"; params.consoleHandlers.LOGERROR(err); return CMD_CONSTANTS.FALSE_RESULT(err);}
        await dbAbstractor.auditHostAction(hostname, "command", KLOUD_CONSTANTS.env.userid(), cmd);

        const tmpFile = path.resolve(os.tmpdir()+"/"+(Math.random().toString(36)+'00000000000000000').slice(2, 11));
        const changeDirectory = workingDirectory ? `cd -- ${_shellQuote(workingDirectory)} || exit $?;\n` : "";
        const cwdMarker = "\x1eKLOUDUST_PWD:";
        const shellCommand = `${changeDirectory}${cmd}\nprintf '\\036KLOUDUST_PWD:%s\\037' "$PWD"\n`;
        try {await fspromises.writeFile(tmpFile, shellCommand, "utf8")} catch (err) {
            params.consoleHandlers.LOGERROR(err); return CMD_CONSTANTS.FALSE_RESULT(err);}

        const xforgeArgs = {
            colors: KLOUD_CONSTANTS.COLORED_OUT, 
            file: `${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/samples/remoteCmd.xf.js`,
            console: params.consoleHandlers,
            other: [
                hostInfo.hostaddress, hostInfo.rootid, hostInfo.rootpw, hostInfo.hostkey, hostInfo.port,
                tmpFile
            ]
        }

        const xforgeResults = await xforge(xforgeArgs);
        let hostOutput = xforgeResults.stdout||"", hostCwd = "";
        const markerStart = hostOutput.lastIndexOf(cwdMarker), markerEnd = hostOutput.indexOf("\x1f", markerStart);
        if (markerStart >= 0 && markerEnd >= 0) {
            hostCwd = hostOutput.slice(markerStart+cwdMarker.length, markerEnd);
            hostOutput = hostOutput.slice(0, markerStart)+hostOutput.slice(markerEnd+1);
        }
        hostOutput = hostOutput.replace(/\[SSH_CMD PID:\d+\] \[OUT\]\n/g, "");
        const hostError = (xforgeResults.stderr||"").replace(/\[SSH_CMD PID:\d+\] \[ERROR\]\n/g, "");
        out += `${out!=""?"\n\n":""}Host output follows for host ${hostname}\n${hostOutput}`;
        return {...xforgeResults, out, stdout: out, resultSQL,
            hostOutput, hostError, hostCwd};
    } else return {...CMD_CONSTANTS.TRUE_RESULT(), out, err: "", stdout: out, stderr: "", resultSQL};
    
}

function _shellQuote(value) {return `'${String(value).replace(/'/g, "'\\''")}'`;}
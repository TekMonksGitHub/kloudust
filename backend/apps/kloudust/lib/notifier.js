/**
 * Emails the cloud admins when a command in NOTIFY_COMMANDS below succeeds.
 * SMTP settings and the subject are in conf/smtp.json.
 * 
 * (C) 2026 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const mustache = require("mustache");
const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);

// The email's text per command: the heading, then a Label: value per line. Never use a param with a password
exports.NOTIFY_COMMANDS = {
    resizeVM: {
        text: "VM resized: {{{params.0}}}\nUser: {{{userid}}}\nOrg: {{{org}}}\nProject: {{{project}}}" +
            "{{#params.1}}\nvCPU: {{{result.before.cpus}}} → {{{.}}}{{/params.1}}" +
            "{{#params.2}}\nMemory: {{{result.before.memory}}} → {{{.}}} MB{{/params.2}}" +
            "{{#result.diskop}}\nDisk {{{.}}}: {{{params.4}}}{{^params.4}}Primary{{/params.4}}, " +
            "{{#result.before.disk}}{{{.}}}{{#params.3}} → {{/params.3}}{{/result.before.disk}}{{{params.3}}} GB{{/result.diskop}}"
    }
};

const HTML = `<table width="100%" cellpadding="0" cellspacing="0" style="background:#f1f2f4;font-family:Arial,Helvetica,sans-serif;color:#333333"><tr><td align="center" style="padding:24px 12px">
<table width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border:1px solid #dcdcdc;border-top:4px solid #bc5205">
<tr><td style="padding:20px 24px 0;font-size:13px;color:#6b6b6b">Kloudust &middot; {{consoleName}}</td></tr>
<tr><td style="padding:6px 24px 16px;font-size:20px;font-weight:bold">{{heading}}</td></tr>
<tr><td style="padding:0 24px 20px"><table width="100%" cellpadding="0" cellspacing="0" style="font-size:14px">
{{#rows}}<tr><td width="35%" style="padding:10px 0;border-top:1px solid #e6e6e6;color:#6b6b6b">{{label}}</td><td style="padding:10px 0;border-top:1px solid #e6e6e6">{{value}}</td></tr>
{{/rows}}</table></td></tr>
<tr><td style="padding:14px 24px;background:#f8f8f8;font-size:12px;color:#6b6b6b">You get this email because you are a cloud admin on this Kloudust console.</td></tr>
</table></td></tr></table>`;

/** Inits the module */
exports.initAsync = async _ => {
    if (!KLOUD_CONSTANTS.CONF.ENABLE_NOTIFICATION) return;
    BLACKBOARD.unsubscribe(KLOUD_CONSTANTS.NOTIFY_EVENT_KEY, _sendNotice);
    BLACKBOARD.subscribe(KLOUD_CONSTANTS.NOTIFY_EVENT_KEY, _sendNotice, {[BLACKBOARD.LOCAL_ONLY]: true});
}

/** Sends the email, must not throw as nothing catches it */
async function _sendNotice(notice) {
    try {
        const consoleName = require(`${KLOUD_CONSTANTS.CONFDIR}/hostname.json`);
        const text = mustache.render(exports.NOTIFY_COMMANDS[notice.command].text, notice), [heading, ...lines] = text.split("\n");
        const rows = lines.map(line => {const [label, ...value] = line.split(": "); return {label, value: value.join(": ")};});
        const admins = (await dbAbstractor.getUserInfoWithRole(KLOUD_CONSTANTS.ROLES.CLOUD_ADMIN)).map(user => user.id);
        if (!admins.length) throw "no cloud admins found";
        const smtp = require(`${KLOUD_CONSTANTS.CONFDIR}/smtp.json`), crypt = require(`${KLOUD_CONSTANTS.MONKSHU_BACKEND_LIBDIR}/crypt.js`);
        await require(`${KLOUD_CONSTANTS.MONKSHU_BACKEND_LIBDIR}/mailer.js`).email(admins.join(","), mustache.render(smtp.subject, {consoleName}), 
            mustache.render(HTML, {consoleName, heading, rows}), text, {...smtp, from: mustache.render(smtp.from, {consoleName})}, {user: smtp.user, pass: crypt.decrypt(smtp.password)});
    } catch (err) { KLOUD_CONSTANTS.LOGERROR(`Unable to send the notice for ${notice.command}: ${err}`); }
}

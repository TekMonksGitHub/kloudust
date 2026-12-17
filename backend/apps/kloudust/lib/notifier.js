/**
 * Emails the audit log messages published to NOTIFY_EVENT_KEY. SMTP settings and the subject are in conf/smtp.json.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const mustache = require("mustache");
const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);

const HTML = `<table width="100%" cellpadding="0" cellspacing="0" style="background:#f1f2f4;font-family:Arial,Helvetica,sans-serif;color:#333333"><tr><td align="center" style="padding:24px 12px">
<table width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border:1px solid #dcdcdc;border-top:4px solid #bc5205">
<tr><td style="padding:20px 24px 0;font-size:13px;color:#6b6b6b">Kloudust &middot; {{consoleName}}</td></tr>
<tr><td style="padding:6px 24px 16px;font-size:20px;font-weight:bold">{{heading}}</td></tr>
<tr><td style="padding:0 24px 20px"><table width="100%" cellpadding="0" cellspacing="0" style="font-size:14px">
{{#rows}}<tr><td width="35%" style="padding:10px 0;border-top:1px solid #e6e6e6;color:#6b6b6b">{{label}}</td><td style="padding:10px 0;border-top:1px solid #e6e6e6">{{value}}</td></tr>
{{/rows}}</table></td></tr>
<tr><td style="padding:14px 24px;background:#f8f8f8;font-size:12px;color:#6b6b6b">You get this email because you are set to be notified on this Kloudust console.</td></tr>
</table></td></tr></table>`;

/** Inits the module */
exports.initAsync = async _ => {
    BLACKBOARD.unsubscribe(KLOUD_CONSTANTS.NOTIFY_EVENT_KEY, sendMail);
    BLACKBOARD.subscribe(KLOUD_CONSTANTS.NOTIFY_EVENT_KEY, sendMail, {[BLACKBOARD.LOCAL_ONLY]: true});
}

/** Emails the audit log message, notify is a user ID or a role */
async function sendMail({notify, message, record}) {
    try {
        const consoleName = require(`${KLOUD_CONSTANTS.CONFDIR}/hostname.json`);
        const rows = [{label: "Resource", value: record.resource}, {label: "Org", value: record.org},
            {label: "Project", value: record.project}, {label: "User", value: record.userid}].filter(row => row.value);
        const text = [message, ...rows.map(row => `${row.label}: ${row.value}`)].join("\n");
        const users = (await dbAbstractor.getUsersByIDOrRole(notify, record.org)).map(user => user.id);
        if (!users.length) throw `no user or role ${notify} found for the org ${record.org}`;
        const smtp = require(`${KLOUD_CONSTANTS.CONFDIR}/smtp.json`), crypt = require(`${KLOUD_CONSTANTS.MONKSHU_BACKEND_LIBDIR}/crypt.js`);
        await require(`${KLOUD_CONSTANTS.MONKSHU_BACKEND_LIBDIR}/mailer.js`).email(users.join(","), mustache.render(smtp.subject, {consoleName}),
            mustache.render(HTML, {consoleName, heading: message, rows}), text, {...smtp, from: mustache.render(smtp.from, {consoleName})}, {user: smtp.user, pass: crypt.decrypt(smtp.password)});
    } catch (err) { KLOUD_CONSTANTS.LOGERROR(`Unable to send the notification for ${record.command}: ${err}`); }
}

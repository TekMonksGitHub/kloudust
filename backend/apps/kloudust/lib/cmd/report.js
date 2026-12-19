/**
 * report.js - Runs a report from conf/reports.json.
 *
 * Params - 0 - project, empty for all, 1 - org, empty for all (only cloud admins can select it),
 *  2 - report name, 3 - from and 4 - to in epoch ms, optional, 5 - page, from 0, 6 - page size, empty for every row,
 *  7 - operation (command name), empty for all
 *
 * Each report has a name, whocanrun, the roles which can run it or * for everyone, and sql, its named queries which
 * run on the audit log's DB. Each query's rows are sent back under its name. The queries can use :project, :org,
 * :from and :to, rows can also use :operation, and :limit and :offset for the page. Only rows uses the project, org
 * and operation picked, the other queries, e.g. totals, get everything the role can see between from and to.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const reportsConf = require(`${KLOUD_CONSTANTS.CONFDIR}/reports.json`);
const roleman = require(`${KLOUD_CONSTANTS.LIBDIR}/roleenforcer.js`);
const auditlog = require(`${KLOUD_CONSTANTS.LIBDIR}/auditlog.js`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);

/**
 * Runs the report
 * @param {array} params The incoming params, as documented above
 */
module.exports.exec = async function(params) {
    const [project_raw="", org_raw="", name, from, to, page_raw, pagesize_raw, operation=""] = [...params];
    const report = reportsConf.find(report => report.name == name);
    if (!report) {const err = `No report named ${name}`; params.consoleHandlers.LOGERROR(err); return CMD_CONSTANTS.FALSE_RESULT(err);}
    if (!report.whocanrun.some(role => role == "*" || role == KLOUD_CONSTANTS.env.role())) {
        params.consoleHandlers.LOGUNAUTH(); return CMD_CONSTANTS.FALSE_RESULT(); }

    // only cloud admins can see other orgs, and users only see their project
    const org = roleman.isCloudAdminLoggedIn() ? "" : roleman.getCurrentOrg(), project = roleman.isNormalUserLoggedIn() ? KLOUD_CONSTANTS.env.prj() : "";
    const values = {project, org, from: parseInt(from) || 0, to: Math.min(parseInt(to) || Date.now(), Date.now())};
    const page = Math.max(parseInt(page_raw) || 0, 0), pagesize = parseInt(pagesize_raw) || 0;
    const picked = {...values, project: project || project_raw, org: org || org_raw, operation, limit: pagesize || -1, offset: page * pagesize};

    const results = {};
    for (const [query, sql] of Object.entries(report.sql)) {
        results[query] = await _runSQL(sql.join("\n"), query == "rows" ? picked : values);
        if (!results[query]) {const err = `Error running the report ${name}`; params.consoleHandlers.LOGERROR(err); return CMD_CONSTANTS.FALSE_RESULT(err);}
    }

    const out = `${results.rows?.length || 0} rows found.`;
    return {result: true, stdout: out, out, err: "", stderr: "", ...results};
}

/** Runs the SQL on the audit log's DB with only the values it uses, as SQLite fails on unused params. @return The rows, or false on error */
function _runSQL(sql, values) {
    const params = Object.fromEntries(Object.entries(values).filter(([key]) => new RegExp(`:${key}\\b`).test(sql)));
    return auditlog.query(sql, params);
}

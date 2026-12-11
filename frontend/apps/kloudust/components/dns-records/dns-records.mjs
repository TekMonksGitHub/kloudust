/* DNS record editor. All DNS API calls are proxied through editDnsRecords. */
import {util} from "/framework/js/util.mjs";
import {monkshu_component} from "/framework/js/monkshu_component.mjs";

const COMPONENT_PATH = util.getModulePath(import.meta);

function elementConnected(host) {
    Object.defineProperty(host, "value", {get: _ => _getValue(host), set: value => _setValue(host, value)});
    let data = {}; try { data = JSON.parse(host.getAttribute("value") || "{}"); } catch (_) {}
    dns_records.setDataByHost(host, data);
}

function elementRendered(host) {
    _setValue(host, dns_records.getDataByHost(host));
}

function addRow(button) { _addRow(dns_records.getShadowRootByContainedElement(button)); }
function removeRow(button) {
    const root = dns_records.getShadowRootByContainedElement(button), container = root.querySelector("#records");
    button.closest(".record-row").remove(); if (!container.children.length) _addRow(root);
}

function _addRow(root, record={type: "A", ttl: 60}) {
    const node = root.querySelector("template").content.cloneNode(true);
    node.querySelector(".name").value = record.name || "";
    node.querySelector(".type").value = record.type || "A";
    node.querySelector(".value").value = record.value || "";
    node.querySelector(".ttl").value = record.ttl ?? 60;
    root.querySelector("#records").appendChild(node);
}

function _getValue(host) {
    const root = dns_records.getShadowRootByHost(host);
    const data = dns_records.getDataByHost(host);
    const records = [...root.querySelectorAll(".record-row")].map(row => ({
        name: row.querySelector(".name").value.trim(), type: row.querySelector(".type").value,
        value: row.querySelector(".value").value.trim(), ttl: Number(row.querySelector(".ttl").value)
    })).filter(record => record.name || record.value);
    return {dns_server: data.dns_server, records};
}

function _setValue(host, value) {
    const root = dns_records.getShadowRootByHost(host), data = typeof value === "string" ? JSON.parse(value) : value || {};
    dns_records.setDataByHost(host, data);
    const container = root.querySelector("#records"); container.innerHTML = "";
    root.querySelector("#status").textContent = data.error || "";
    for (const record of data.records || []) _addRow(root, record);
    if (!container.children.length) _addRow(root);
}

export const dns_records = {trueWebComponentMode: true, elementConnected, elementRendered, addRow, removeRow};
monkshu_component.register("dns-records", `${COMPONENT_PATH}/dns-records.html`, dns_records);

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parse } from "yaml";
import { convertClashNode } from "../src/clash-nodes.js";
import { convertClashRules, convertClashRuleSet, downloadClashRuleSet, findClashRuleSource, ruleSource } from "../src/clash-rules.js";
import { convertSurgeToClash, renderClashProfile } from "../src/render-clash.js";
import { renderSurgeProfile } from "../src/render-surge.js";
import { allocateNodes, parsePoolNodes, userGroups } from "../src/node-pool.js";
import { buildSubscriptionUrl, readSubscriptionOptions } from "../src/subscription-options.js";
import { magicRuleUrl } from "../src/magic-rules.js";
import { ASSETS } from "../src/generated/assets.js";
import { orderedSmartPriority, splitSurgeList, surgeAssignment, surgeOptions, surgeSections } from "../src/surge-format.js";

const context = { requestUrl: "https://atlas.example/AtlasRouter", token: `ar_${"a".repeat(64)}` };
const wechatUrl = "https://cdn.jsdelivr.net/gh/jarieshan/AtlasRouter@master/surge/rule-sets/WeChat.list";
const customDirectUrl = "https://cdn.jsdelivr.net/gh/jarieshan/AtlasRouter@master/surge/rule-sets/CustomDirect.list";
const customRejectUrl = "https://cdn.jsdelivr.net/gh/jarieshan/AtlasRouter@master/surge/rule-sets/CustomReject.list";
const redPocketUrl = "https://cdn.jsdelivr.net/gh/jarieshan/AtlasRouter@master/surge/rule-sets/RedPocket.list";
const coinUrl = "https://cdn.jsdelivr.net/gh/jarieshan/AtlasRouter@master/surge/rule-sets/Coin.list";
const customAIUrl = "https://cdn.jsdelivr.net/gh/jarieshan/AtlasRouter@master/surge/rule-sets/CustomAI.list";
const directUrl = magicRuleUrl("China", "surge", context.requestUrl);
const mediaRules = ["Netflix", "Disney", "Spotify", "TIDAL", "TikTok"];
const generalSiteRules = ["Alphabet", "GitHub", "Wikimedia"];
const iconBase = "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/";
const uuid = "11111111-2222-4333-8444-555555555555";
const vmess = `vmess, vmess.example.com, 443, username=${uuid}, vmess-aead=true, tls=true`;
const tcpDnsServers = ["tcp://223.5.5.5", "tcp://119.29.29.29"];
const dohCanary = { "use-application-dns.net": "rcode://name_error" };

function profile() {
  const state = { nodes: parsePoolNodes([
    { id: "hk", line: "🇭🇰 HK IDC = trojan, hk.example.com, 443, password=TEST_ONLY" },
    { id: "us2", line: `🇺🇸 US ISP 2 = ${vmess}` },
    { id: "us1", line: `🇺🇸 US ISP 1 = ${vmess}` },
    { id: "warp", line: "🇺🇸 US WARP = ss, warp.example.com, 443, encrypt-method=aes-128-gcm, password=TEST_ONLY" },
  ]), users: [{ id: "other", enabled: true }, { id: "user", enabled: true }] };
  allocateNodes(state, "2026-01-01T00:00:00Z");
  const groups = userGroups(state, "user");
  return { ...context, groups, nodes: groups.flatMap((group) => group.nodes) };
}

test("subscription DNS follows policy changes and new external DIRECT domain sets", async (t) => {
  const template = ASSETS.template;
  t.after(() => { ASSETS.template = template; });
  const domainSet = "https://rules.example/direct-domains.txt?revision=2";
  ASSETS.template = template
    .replace("{{RULESET_IBKR}},DIRECT", "{{RULESET_IBKR}},Proxy")
    .replace("{{RULESET_LongBridge}},Proxy", "{{RULESET_LongBridge}},DIRECT")
    .replace("{{RULE_LINES}}", [
      "{{RULE_LINES}}",
      `DOMAIN-SET,${domainSet},DIRECT`,
      `DOMAIN-SET,${domainSet},DIRECT,no-resolve`,
    ].join("\n"));

  const surge = renderSurgeProfile({ ...profile(), options: { doh: false } });
  const hosts = surgeSections(surge).get("host");
  const servers = ["223.5.5.5", "119.29.29.29"];
  const longBridge = magicRuleUrl("LongBridge", "surge", context.requestUrl);
  const ibkr = magicRuleUrl("IBKR", "surge", context.requestUrl);
  assert.ok(hosts.includes(`RULE-SET:${longBridge} = server:${servers.join(", ")}`));
  assert.ok(!hosts.some((line) => line.startsWith(`RULE-SET:${ibkr} =`)));
  assert.deepEqual(hosts.filter((line) => line.startsWith(`DOMAIN-SET:${domainSet} =`)), [
    `DOMAIN-SET:${domainSet} = server:${servers.join(", ")}`,
  ]);
  assert.ok(!hosts.some((line) => /^RULE-SET:(?:SYSTEM|LAN) =/.test(line)));

  const { config } = await convertSurgeToClash(surge, context);
  const policies = config.dns["nameserver-policy"];
  const provider = await ruleSource(["DOMAIN-SET", domainSet]);
  assert.deepEqual(policies[`rule-set:${provider.id}`], tcpDnsServers);
  assert.deepEqual(policies["rule-set:LongBridge"], tcpDnsServers);
  assert.ok(!Object.hasOwn(policies, "rule-set:IBKR"));
});

test("subscription options default to Surge, validate duplicates, and preserve only supported options in managed URLs", () => {
  assert.deepEqual(readSubscriptionOptions(new URLSearchParams()), { client: "surge", doh: true, tencentOa: false, wifiAssist: false, vless: false });
  assert.deepEqual(readSubscriptionOptions(new URLSearchParams("client=clash&doh=1")), { client: "clash", doh: true, tencentOa: false, wifiAssist: false, vless: false });
  assert.deepEqual(readSubscriptionOptions(new URLSearchParams("doh=0")), { client: "surge", doh: false, tencentOa: false, wifiAssist: false, vless: false });
  for (const query of ["client=", "client=other", "client=clash&client=surge", "doh=true", "doh=", "doh=1&doh=0"]) {
    assert.throws(() => readSubscriptionOptions(new URLSearchParams(query)), (error) => error.status === 400);
  }
  const input = profile();
  const plain = renderSurgeProfile({ ...input, options: { doh: false } });
  const encrypted = renderSurgeProfile({ ...input, requestUrl: `${context.requestUrl}?unknown=secret#fragment` });
  assert.doesNotMatch(plain, /^encrypted-dns-(?:server|follow-outbound-mode) =/m);
  assert.deepEqual(plain.match(/^hijack-dns\s*=.*$/gm), ["hijack-dns = 8.8.8.8:53, 8.8.4.4:53"]);
  assert.match(encrypted, /^encrypted-dns-server = https:\/\/cloudflare-dns\.com\/dns-query, https:\/\/dns\.google\/dns-query$/m);
  assert.match(encrypted, /^encrypted-dns-follow-outbound-mode = true$/m);
  for (const url of [customDirectUrl, wechatUrl, ...["IBKR", "Direct", "iCloud", "Apple"].map((name) => magicRuleUrl(name, "surge", context.requestUrl)), directUrl]) {
    assert.ok(plain.split("\n").includes(`RULE-SET:${url} = server:223.5.5.5, 119.29.29.29`));
    assert.ok(encrypted.split("\n").includes(`RULE-SET:${url} = server:https://dns.alidns.com/dns-query, https://doh.pub/dns-query`));
  }
  assert.doesNotMatch(plain, /jsdelivr\.net\/gh\/Loyalsoldier\/surge-rules/);
  for (const config of [plain, encrypted]) {
    assert.ok(config.split("\n").includes(`Auto = url-test, include-all-proxies=true, interval=120, tolerance=50, icon-url=${iconBase}Auto.png`));
    assert.doesNotMatch(config, /tailnet|tailscale/i);
    assert.match(config, /^Proxy = select, 🇺🇸USA-ISP, 🇺🇸USA-WARP, 🇭🇰HK-IDC, Auto, DIRECT, /m);
    assert.match(config, /\[Host\]\n\nzslab\.ai = server:223\.5\.5\.5, 119\.29\.29\.29\n\*\.zslab\.ai = server:223\.5\.5\.5, 119\.29\.29\.29\n/);
    assert.ok(config.split("\n").includes(`DoH Proxy = smart, 🇭🇰 HK IDC, icon-url=${iconBase}Server.png, hidden=true`));
    assert.doesNotMatch(config, /^PROTOCOL,DOH,/m);
    const hosts = config.split("[Host]\n")[1].split("[Proxy]\n")[0];
    for (const hostname of ["dns.alidns.com", "doh.pub"]) {
      const mapping = `${hostname} = server:223.5.5.5, 119.29.29.29`;
      assert.ok(hosts.split("\n").includes(mapping));
      assert.ok(hosts.indexOf(mapping) < hosts.indexOf(`RULE-SET:${directUrl}`));
    }
    for (const hostname of ["atlasrouter.zslab.ai"]) {
      const directRule = `DOMAIN,${hostname},DIRECT`;
      assert.ok(config.indexOf(directRule) >= 0);
      assert.ok(config.indexOf(directRule) < config.indexOf("DOMAIN,dns.alidns.com,DIRECT"));
    }
    for (const [hostname, policy] of [["cloudflare-dns.com", "DoH Proxy"], ["dns.google", "DoH Proxy"], ["dns.alidns.com", "DIRECT"], ["doh.pub", "DIRECT"]]) {
      const rule = `DOMAIN,${hostname},${policy}`;
      assert.ok(config.includes(rule));
      assert.ok(config.indexOf(rule) < config.indexOf("RULE-SET,https://"));
      assert.ok(config.indexOf(rule) < config.indexOf("GEOIP,CN,DIRECT"));
    }
    const rules = config.split("[Rule]\n")[1].split("[MITM]")[0].split("\n").filter((line) => line && !line.startsWith("#"));
    const redPocketRule = `RULE-SET,${redPocketUrl},🇺🇸USA-ISP,no-resolve`;
    assert.ok(rules.includes(redPocketRule));
    assert.ok(rules.indexOf(redPocketRule) < rules.indexOf(`RULE-SET,${customDirectUrl},DIRECT,no-resolve`));
    const speedtestRule = `RULE-SET,${magicRuleUrl("Speedtest", "surge", context.requestUrl)},Speedtest,no-resolve`;
    assert.ok(rules.includes(speedtestRule));
    assert.ok(rules.indexOf(speedtestRule) < rules.indexOf(`RULE-SET,${customDirectUrl},DIRECT,no-resolve`));
    for (const [name, policy] of [["Direct", "DIRECT"], ["Cloudflare", "AIProxy"], ["Netflix", "GlobalMedia"], ["China", "DIRECT"]]) {
      assert.ok(rules.indexOf(speedtestRule) < rules.indexOf(`RULE-SET,${magicRuleUrl(name, "surge", context.requestUrl)},${policy},no-resolve`));
    }
    assert.deepEqual(rules.slice(-7), [
      ...generalSiteRules.map((name) => `RULE-SET,${magicRuleUrl(name, "surge", context.requestUrl)},GeneralSite,no-resolve`),
      "RULE-SET,LAN,DIRECT", `RULE-SET,${directUrl},DIRECT,no-resolve`, "GEOIP,CN,DIRECT", "FINAL,FINAL,dns-failed"]);
  }
  assert.deepEqual(encrypted.match(/^hijack-dns\s*=.*$/gm), ["hijack-dns = 8.8.8.8:53, 8.8.4.4:53"]);
  assert.equal(encrypted.match(/^#!MANAGED-CONFIG (\S+)/)[1], `${context.requestUrl}?token=${context.token}`);
  assert.equal(plain.match(/^#!MANAGED-CONFIG (\S+)/)[1], `${context.requestUrl}?token=${context.token}&doh=0`);
  assert.doesNotMatch(encrypted, /unknown=|#fragment/);
  assert.equal(buildSubscriptionUrl(context.requestUrl, context.token, { client: "clash", doh: true }), `${context.requestUrl}?token=${context.token}&client=clash`);
  assert.equal(buildSubscriptionUrl(context.requestUrl, context.token, { client: "clash", doh: false }), `${context.requestUrl}?token=${context.token}&client=clash&doh=0`);
});

test("Wi-Fi Assist defaults off, persists in managed URLs and maps to ProjectClash cellular fallback", async () => {
  const input = profile();
  const plain = renderSurgeProfile(input);
  assert.match(plain, /^wifi-assist = false$/m);
  const baseline = await convertSurgeToClash(plain, context);
  assert.equal(baseline.config["network-strategy"], undefined);
  assert.equal(baseline.config["fallback-network-type"], undefined);
  assert.ok(baseline.warnings.every((warning) => !warning.includes("wifi-assist")));
  for (const client of ["surge", "clash"]) {
    // zslab.ai DNS differs by client, so compare each client with its own default rendering.
    const expected = (await convertSurgeToClash(renderSurgeProfile({ ...input, options: { client } }), context)).config;
    for (const value of ["0", "1"]) {
      const options = readSubscriptionOptions(new URLSearchParams({ client, wifi_assist: value }));
      assert.equal(options.wifiAssist, value === "1");
      const source = renderSurgeProfile({ ...input, options });
      assert.ok(source.split("\n").includes(`wifi-assist = ${value === "1"}`));
      const managed = new URL(source.match(/^#!MANAGED-CONFIG (\S+)/)[1]);
      assert.equal(managed.searchParams.get("wifi_assist"), value === "1" ? "1" : null);
      assert.equal(managed.href, buildSubscriptionUrl(context.requestUrl, context.token, options));
      const { config, warnings } = await convertSurgeToClash(source, context);
      assert.equal(config["network-strategy"], value === "1" ? "fallback" : undefined);
      assert.deepEqual(config["fallback-network-type"], value === "1" ? ["cellular"] : undefined);
      assert.equal(config["network-type"], undefined);
      assert.equal(config["wifi-assist"], undefined);
      assert.equal(warnings.some((warning) => warning.includes("wifi-assist") && warning.includes("ProjectClash")), value === "1");
      delete config["network-strategy"];
      delete config["fallback-network-type"];
      assert.deepEqual(config, expected);
    }
  }
  for (const query of ["wifi_assist=", "wifi_assist=true", "wifi_assist=2", "wifi_assist=1&wifi_assist=1", "wifi_assist=0&wifi_assist=1"]) {
    assert.throws(() => readSubscriptionOptions(new URLSearchParams(query)), (error) => error.status === 400);
  }
  const invalid = await convertSurgeToClash(plain.replace("wifi-assist = false", "wifi-assist = invalid"), context);
  assert.ok(invalid.warnings.includes("General wifi-assist: invalid value omitted"));
  assert.equal(invalid.config["network-strategy"], undefined);
});

test("vless defaults off, accepts only 0 or 1 and persists in managed URLs", () => {
  const input = profile();
  for (const client of ["surge", "clash"]) for (const value of ["0", "1"]) {
    const options = readSubscriptionOptions(new URLSearchParams({ client, vless: value }));
    assert.equal(options.vless, value === "1");
    const managed = new URL(renderSurgeProfile({ ...input, options }).match(/^#!MANAGED-CONFIG (\S+)/)[1]);
    assert.equal(managed.searchParams.get("vless"), value === "1" ? "1" : null);
    assert.equal(managed.href, buildSubscriptionUrl(context.requestUrl, context.token, options));
  }
  for (const query of ["vless=", "vless=true", "vless=2", "vless=1&vless=1", "vless=0&vless=1"]) {
    assert.throws(() => readSubscriptionOptions(new URLSearchParams(query)), (error) => error.status === 400);
  }
});

test("Clash output is derived from the rendered Surge profile and retains sorting, allocation and rules", async () => {
  const input = profile();
  const wechatSource = await ruleSource(["RULE-SET", wechatUrl]);
  const customDirectSource = await ruleSource(["RULE-SET", customDirectUrl]);
  const customRejectSource = await ruleSource(["RULE-SET", customRejectUrl]);
  const redPocketSource = await ruleSource(["RULE-SET", redPocketUrl]);
  const coinSource = await ruleSource(["RULE-SET", coinUrl]);
  const customAISource = await ruleSource(["RULE-SET", customAIUrl]);
  const directSource = await ruleSource(["RULE-SET", directUrl]);
  for (const source of [wechatSource, customDirectSource, customRejectSource, redPocketSource, coinSource, customAISource]) {
    assert.deepEqual(await findClashRuleSource(`${source.id}.txt`), source);
  }
  assert.equal(await findClashRuleSource(`${directSource.id}.txt`), null);
  for (const doh of [false, true]) {
    const surge = renderSurgeProfile({ ...input, options: { doh, client: "clash" } });
    const output = await renderClashProfile(surge, context);
    const config = parse(output);
    assert.doesNotMatch(output, /tailnet|tailscale/i);
    assert.equal(config["x-clash-block-quic"], "all-proxy");
    for (const hostname of ["atlasrouter.zslab.ai"]) {
      const index = config.rules.indexOf(`DOMAIN,${hostname},DIRECT`);
      assert.ok(index >= 0);
      assert.ok(index < config.rules.findIndex((rule) => rule.startsWith("RULE-SET,")));
    }
    assert.deepEqual(config.proxies.map((node) => node.name), ["🇺🇸 US ISP 1", "🇺🇸 US ISP 2", "🇺🇸 US WARP", "🇭🇰 HK IDC"]);
    for (const group of input.groups) {
      assert.equal(config["proxy-groups"].find(({ name }) => name === group.group).type, "fallback");
      assert.equal(config["proxy-groups"].find(({ name }) => name === group.group).interval, 120);
      assert.deepEqual(config["proxy-groups"].find(({ name }) => name === group.group).proxies, group.nodes.map(({ name }) => name));
      assert.equal(config["proxy-groups"].find(({ name }) => name === group.group).hidden, group.group.endsWith("-ISP") ? undefined : true);
      assert.equal(config["proxy-groups"].find(({ name }) => name === group.group).icon, undefined);
    }
    const icons = { "Proxy": "Proxy", "FINAL": "Proxy", "Speedtest": "Speedtest", "AIProxy": "AI", "iCloud": "iCloud", "WeChat": "WeChat", "Telegram": "Telegram", "X": "X", "YouTube": "YouTube", "GlobalMedia": "Media", "OverseasFinance": "Cryptocurrency", "ISP First": "Global", "GeneralSite": "Area" };
    assert.deepEqual(config["proxy-groups"].filter((group) => group.type === "select").map((group) => group.name), Object.keys(icons));
    for (const [name, file] of Object.entries(icons)) assert.equal(config["proxy-groups"].find((group) => group.name === name)?.icon, `${iconBase}${file}.png`);
    for (const name of ["Proxy", "AIProxy", "X"]) {
      assert.deepEqual(config["proxy-groups"].find((group) => group.name === name).proxies, ["🇺🇸USA-ISP", "🇺🇸USA-WARP", "🇭🇰HK-IDC", name === "Proxy" ? "Auto" : "Proxy", "DIRECT"]);
    }
    assert.deepEqual(config["proxy-groups"].find(({ name }) => name === "FINAL"), {
      name: "FINAL", type: "select", proxies: ["Auto", "Proxy", "🇭🇰HK-IDC", "🇺🇸USA-WARP", "🇺🇸USA-ISP", "DIRECT"], icon: `${iconBase}Proxy.png`,
    });
    assert.deepEqual(config["proxy-groups"].find(({ name }) => name === "Speedtest"), {
      name: "Speedtest", type: "select", proxies: ["🇭🇰HK-IDC", "🇺🇸USA-WARP", "🇺🇸USA-ISP", "DIRECT"], icon: `${iconBase}Speedtest.png`,
    });
    const speedtestRule = "RULE-SET,Speedtest,Speedtest,no-resolve";
    assert.ok(config.rules.includes(speedtestRule));
    assert.ok(config.rules.indexOf(speedtestRule) < config.rules.indexOf(`RULE-SET,${customDirectSource.id},DIRECT,no-resolve`));
    for (const [name, policy] of [["Direct", "DIRECT"], ["Cloudflare", "AIProxy"], ["Netflix", "GlobalMedia"], ["China", "DIRECT"]]) {
      assert.ok(config.rules.indexOf(speedtestRule) < config.rules.indexOf(`RULE-SET,${name},${policy},no-resolve`));
    }
    assert.deepEqual(config["proxy-groups"].find((group) => group.name === "GlobalMedia").proxies, ["🇺🇸USA-WARP", "🇭🇰HK-IDC", "🇺🇸USA-ISP", "Proxy", "DIRECT"]);
    for (const name of ["AppleProxy", "AppleDirect"]) assert.ok(!config["proxy-groups"].some((group) => group.name === name), name);
    const icloud = config["proxy-groups"].find((group) => group.name === "iCloud");
    assert.deepEqual(icloud.proxies, ["DIRECT", "🇭🇰HK-IDC", "🇺🇸USA-WARP", "🇺🇸USA-ISP"]);
    assert.ok(!icloud.hidden);
    const wechat = config["proxy-groups"].find((group) => group.name === "WeChat");
    assert.deepEqual(wechat.proxies, ["DIRECT", "🇭🇰HK-IDC", "🇺🇸USA-WARP", "🇺🇸USA-ISP"]);
    assert.ok(!wechat.hidden);
    assert.ok(config.rules.includes(`RULE-SET,${wechatSource.id},WeChat,no-resolve`));
    assert.deepEqual(config["proxy-groups"].find((group) => group.name === "OverseasFinance").proxies, ["🇺🇸USA-ISP", "🇺🇸USA-WARP", "🇭🇰HK-IDC", "DIRECT"]);
    assert.ok(config.rules.includes("RULE-SET,IBKR,DIRECT,no-resolve"));
    assert.ok(config.rules.includes("RULE-SET,LongBridge,Proxy,no-resolve"));
    for (const name of ["Binance", "OKX", "Bybit", "PayPal", "eBay", "Stripe", "Wise"]) assert.ok(config.rules.includes(`RULE-SET,${name},OverseasFinance,no-resolve`), name);
    assert.ok(config.rules.includes(`RULE-SET,${coinSource.id},OverseasFinance,no-resolve`));
    assert.deepEqual(config["proxy-groups"].find((group) => group.name === "ISP First").proxies, ["🇺🇸USA-ISP", "🇺🇸USA-WARP", "🇭🇰HK-IDC"]);
    for (const name of ["AppleProxy", "Facebook", "Threads", "Reddit", "Line"]) assert.ok(config.rules.includes(`RULE-SET,${name},ISP First,no-resolve`), name);
    assert.deepEqual(config["proxy-groups"].find((group) => group.name === "GeneralSite").proxies, ["🇭🇰HK-IDC", "🇺🇸USA-ISP", "🇺🇸USA-WARP"]);
    const telegram = config["proxy-groups"].find((group) => group.name === "Telegram");
    assert.deepEqual(telegram.proxies, ["🇭🇰HK-IDC", "🇺🇸USA-WARP", "🇺🇸USA-ISP", "Proxy", "DIRECT"]);
    assert.ok(!telegram.hidden);
    const youtube = config["proxy-groups"].find((group) => group.name === "YouTube");
    assert.deepEqual(youtube.proxies, ["🇺🇸USA-WARP", "🇭🇰HK-IDC", "🇺🇸USA-ISP"]);
    assert.ok(!youtube.hidden);
    const youtubeRule = "RULE-SET,YouTube,YouTube,no-resolve";
    assert.ok(config.rules.includes(youtubeRule));
    assert.ok(config.rules.indexOf(youtubeRule) < config.rules.indexOf("RULE-SET,Netflix,GlobalMedia,no-resolve"));
    assert.deepEqual(config.rules.filter((rule) => rule.endsWith(",GlobalMedia,no-resolve")),
      ["AppleTV", ...mediaRules].map((name) => `RULE-SET,${name},GlobalMedia,no-resolve`));
    for (const group of config["proxy-groups"].filter((group) => group.type === "select")) assert.ok(!group.proxies.includes("REJECT"), group.name);
    // The SS WARP node has no UDP relay; rules that can select it reject skipped UDP like Surge.
    assert.deepEqual(config.rules.slice(-2), ["MATCH,FINAL", "NETWORK,UDP,REJECT"]);
    assert.equal(config.rules[config.rules.indexOf(youtubeRule) + 1], "AND,((NETWORK,UDP),(RULE-SET,YouTube,no-resolve)),REJECT");
    for (const rule of ["RULE-SET,IBKR,DIRECT,no-resolve", "RULE-SET,China,DIRECT,no-resolve", "DOMAIN,dns.alidns.com,DIRECT"]) {
      assert.doesNotMatch(config.rules[config.rules.indexOf(rule) + 1], /UDP/, rule);
    }
    const twins = config.rules.filter((rule) => rule.startsWith("AND,((NETWORK,UDP),") || rule === "NETWORK,UDP,REJECT");
    assert.ok(twins.every((rule) => rule.endsWith(",REJECT")));
    assert.match(output, new RegExp(`^# Rules: ${twins.length} rules may select a node without UDP relay; their UDP falls back to REJECT as in Surge$`, "m"));
    const resolvedLan = config.rules.indexOf("IP-CIDR,192.168.0.0/16,DIRECT");
    const directRule = config.rules.indexOf("RULE-SET,China,DIRECT,no-resolve");
    assert.ok(resolvedLan >= 0 && resolvedLan < directRule);
    const generalSiteIndexes = generalSiteRules.map((name) => config.rules.indexOf(`RULE-SET,${name},GeneralSite,no-resolve`));
    assert.deepEqual(generalSiteIndexes, [...generalSiteIndexes].sort((a, b) => a - b));
    assert.ok(config.rules.indexOf("RULE-SET,TikTok,GlobalMedia,no-resolve") < generalSiteIndexes[0] && generalSiteIndexes.at(-1) < resolvedLan);
    assert.ok(config.rules.includes(`RULE-SET,${customRejectSource.id},REJECT,no-resolve`));
    assert.ok(config.rules.includes(`RULE-SET,${redPocketSource.id},🇺🇸USA-ISP,no-resolve`));
    assert.deepEqual(config.dns.nameserver, doh ? ["https://cloudflare-dns.com/dns-query#RULES", "https://dns.google/dns-query#RULES"] : [...tcpDnsServers, "system"]);
    // Node bootstrap must not depend on the proxy used by encrypted DNS.
    assert.deepEqual(config.dns["proxy-server-nameserver"], [...tcpDnsServers, "system"]);
    assert.equal(config.dns["enhanced-mode"], "fake-ip");
    assert.deepEqual(config.dns["fake-ip-filter"], ["+.msftconnecttest.com", "+.msftncsi.com", "use-application-dns.net"]);
    assert.deepEqual(config.profile, { "store-fake-ip": true });
    assert.equal(config["unified-delay"], true);
    assert.equal(config["tcp-concurrent"], true);
    assert.equal(config["geo-auto-update"], true);
    assert.equal(config["geo-update-interval"], 168);
    assert.deepEqual(config["geox-url"], {
      geoip: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/geoip-lite.dat",
      geosite: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/geosite-lite.dat",
      mmdb: "https://cdn.jsdelivr.net/gh/Loyalsoldier/geoip@release/Country-without-asn.mmdb",
      asn: "https://cdn.jsdelivr.net/gh/Loyalsoldier/geoip@release/GeoLite2-ASN.mmdb",
    });
    for (const group of config["proxy-groups"].filter(({ type }) => type !== "select")) {
      assert.equal(group.url, "https://cp.cloudflare.com/generate_204", group.name);
      assert.equal(group.timeout, 10000, group.name);
      assert.equal(group.interval, 120, group.name);
      assert.equal(group["expected-status"], 204, group.name);
    }
    // Apple and MagicRule Direct are DIRECT too; foreign DoH would hand them overseas CDN addresses.
    assert.deepEqual(config.dns["nameserver-policy"], {
      ...dohCanary,
      "zslab.ai": tcpDnsServers, ".zslab.ai": tcpDnsServers,
      "dns.alidns.com": tcpDnsServers, "doh.pub": tcpDnsServers,
      ...Object.fromEntries([customDirectSource.id, "IBKR", "Direct", wechatSource.id, "iCloud", "Apple", "China"].map((provider) => [`rule-set:${provider}`, doh
        ? ["https://dns.alidns.com/dns-query#RULES", "https://doh.pub/dns-query#RULES"]
        : tcpDnsServers])),
    });
    const auto = config["proxy-groups"].find((group) => group.name === "Auto");
    assert.equal(auto.type, "url-test");
    assert.equal(auto.icon, `${iconBase}Auto.png`);
    assert.deepEqual(auto.proxies, config.proxies.map(({ name }) => name));
    assert.equal(auto.interval, 120);
    assert.equal(auto.tolerance, 50);
    assert.ok(!auto.hidden);
    const dohProxy = config["proxy-groups"].find((group) => group.name === "DoH Proxy");
    assert.equal(dohProxy.type, "url-test");
    assert.equal(dohProxy.icon, `${iconBase}Server.png`);
    assert.equal(dohProxy.hidden, true);
    assert.deepEqual(dohProxy.proxies, ["🇭🇰 HK IDC"]);
    assert.equal(dohProxy.interval, 120);
    assert.equal(dohProxy.tolerance, 50);
    for (const hostname of ["cloudflare-dns.com", "dns.google"]) assert.ok(config.rules.includes(`DOMAIN,${hostname},DoH Proxy`));
    for (const hostname of ["dns.alidns.com", "doh.pub"]) assert.ok(config.rules.includes(`DOMAIN,${hostname},DIRECT`));
    assert.ok(config.rules.every((rule) => !rule.startsWith("PROTOCOL,")));
    assert.match(output, /smart approximated by url-test/);
    assert.doesNotMatch(output, /ordered smart converted to fallback/);
    assert.doesNotMatch(output, /Host entry|Section host|encrypted-dns-follow-outbound-mode: unsupported/);
    assert.deepEqual(config.tun?.["dns-hijack"], ["any:53", "tcp://any:53"]);
    assert.deepEqual(config.dns["default-nameserver"], tcpDnsServers);
    assert.ok(config.rules.includes(`RULE-SET,${customDirectSource.id},DIRECT,no-resolve`));
    assert.deepEqual(Object.keys(config["rule-providers"]), [customRejectSource.id, redPocketSource.id, "Speedtest", customDirectSource.id, "IBKR", "LongBridge", "Direct", wechatSource.id, "Cloudflare", "OpenAI", "Anthropic", "Gemini", "Grok", "Cursor", "Perplexity", customAISource.id, "AppleIntelligence", "AppleTV", "iCloud", "AppleProxy", "Apple", "Telegram", "Twitter", "Discord", "YouTube", coinSource.id, "Binance", "OKX", "Bybit", "PayPal", "eBay", "Stripe", "Wise", "Facebook", "Threads", "Reddit", "Line", ...mediaRules, ...generalSiteRules, "China"]);
    for (const id of ["Cloudflare", "Grok", "Cursor", "Perplexity", customAISource.id]) assert.ok(config.rules.includes(`RULE-SET,${id},AIProxy,no-resolve`), id);
    assert.deepEqual(config.rules.filter((rule) => /^RULE-SET,(?:AppleTV|AppleIntelligence|iCloud|AppleProxy|Apple),/.test(rule)), [
      "RULE-SET,AppleIntelligence,AIProxy,no-resolve",
      "RULE-SET,AppleTV,GlobalMedia,no-resolve",
      "RULE-SET,iCloud,iCloud,no-resolve",
      "RULE-SET,AppleProxy,ISP First,no-resolve",
      "RULE-SET,Apple,DIRECT,no-resolve",
    ]);
    const repository = new Map([customRejectSource, redPocketSource, customDirectSource, wechatSource, customAISource, coinSource].map((source) => [source.id, source.url]));
    for (const [name, provider] of Object.entries(config["rule-providers"])) {
      assert.equal(provider.url, repository.get(name) ?? magicRuleUrl(name, "mihomo", context.requestUrl));
      assert.ok(!provider.url.includes(context.token));
      assert.equal(provider.behavior, "classical");
      assert.equal(provider.format, repository.has(name) ? "text" : "yaml");
      assert.equal(provider.interval, 86400);
    }
    assert.match(output, /General skip-proxy: unsupported setting omitted/);
    assert.doesNotMatch(output, /#!MANAGED-CONFIG|\.sgmodule|{{|💎 Select/);
  }
});

test("RedPocket rejects instead of selecting another region or IP type when US ISP is disabled", async () => {
  const state = { nodes: parsePoolNodes([
    { id: "hk", line: `🇭🇰 HK ISP = ${vmess}` },
    { id: "idc", line: `🇺🇸 US IDC = ${vmess}` },
    { id: "warp", line: `🇺🇸 US WARP = ${vmess}` },
    { id: "disabled", line: `🇺🇸 US ISP = ${vmess}`, enabled: false },
  ]), users: [{ id: "user", enabled: true }] };
  allocateNodes(state, "2026-01-01T00:00:00Z");
  const groups = userGroups(state, "user");
  const source = renderSurgeProfile({ ...context, groups, nodes: groups.flatMap((group) => group.nodes) });
  assert.ok(source.split("\n").includes(`RULE-SET,${redPocketUrl},REJECT,no-resolve`));
  assert.doesNotMatch(source, /^🇺🇸USA-ISP =/m);
  const { config } = await convertSurgeToClash(source, context);
  const { id } = await ruleSource(["RULE-SET", redPocketUrl]);
  assert.ok(config.rules.includes(`RULE-SET,${id},REJECT,no-resolve`));
  assert.equal(config["rule-providers"][id].url, redPocketUrl);
});

test("RedPocket retains compatible US ISP nodes and rejects when Clash removes all of them", async () => {
  const source = renderSurgeProfile(profile());
  const { id } = await ruleSource(["RULE-SET", redPocketUrl]);
  for (const keepCompatible of [false, true]) {
    const changed = source.replace(/^(🇺🇸 US ISP ([12]) = .+)$/gm, (line, _, index) =>
      keepCompatible && index === "1" ? line : `${line}, unsupported-option=NEVER_LOG_THIS`);
    const { config, warnings } = await convertSurgeToClash(changed, context);
    const group = config["proxy-groups"].find(({ name }) => name === "🇺🇸USA-ISP");
    if (keepCompatible) assert.deepEqual(group.proxies, ["🇺🇸 US ISP 1"]);
    else {
      assert.equal(group, undefined);
      assert.ok(warnings.some((warning) => warning.includes("no compatible US ISP proxy; using REJECT")));
    }
    assert.ok(config.rules.includes(`RULE-SET,${id},${keepCompatible ? "🇺🇸USA-ISP" : "REJECT"},no-resolve`));
    assert.equal(config["rule-providers"][id].url, redPocketUrl);
    assert.doesNotMatch(warnings.join("\n"), /NEVER_LOG_THIS/);
  }
});

test("hidden DoH Proxy contains only enabled IDC nodes across regions for each user", async () => {
  const state = { nodes: parsePoolNodes([
    { id: "hk1", line: `🇭🇰 HK IDC 1 = ${vmess}` },
    { id: "hk2", line: `🇭🇰 HK IDC 2 = ${vmess}` },
    { id: "us", line: `🇺🇸 US IDC = ${vmess}` },
    { id: "isp", line: `🇺🇸 US ISP = ${vmess}` },
    { id: "warp", line: `🇺🇸 US WARP = ${vmess}` },
    { id: "disabled", line: `🇸🇬 SG IDC = ${vmess}`, enabled: false },
  ]), users: [{ id: "alice", enabled: true }, { id: "bob", enabled: true }] };
  allocateNodes(state, "2026-01-01T00:00:00Z");
  for (const [index, user] of state.users.entries()) for (const doh of [false, true]) {
    const groups = userGroups(state, user.id);
    const source = renderSurgeProfile({ ...context, groups, nodes: groups.flatMap((group) => group.nodes), options: { doh } });
    const members = ["🇺🇸 US IDC", ...["🇭🇰 HK IDC 1", "🇭🇰 HK IDC 2"].slice(index), ...["🇭🇰 HK IDC 1", "🇭🇰 HK IDC 2"].slice(0, index)];
    const line = source.split("\n").find((line) => line.startsWith("DoH Proxy = "));
    assert.deepEqual(splitSurgeList(surgeAssignment(line)[1]), ["smart", ...members, `icon-url=${iconBase}Server.png`, "hidden=true"]);
    const { config } = await convertSurgeToClash(source, context);
    const group = config["proxy-groups"].find(({ name }) => name === "DoH Proxy");
    assert.equal(group.type, "url-test");
    assert.equal(group.hidden, true);
    assert.deepEqual(group.proxies, members);
  }
});

test("subscriptions without IDC nodes reject foreign DoH while retaining domestic DNS and other policies", async () => {
  const input = profile();
  const groups = input.groups.filter((group) => group.nodes[0].ipType !== "IDC");
  for (const doh of [false, true]) {
    const source = renderSurgeProfile({ ...input, groups, nodes: groups.flatMap((group) => group.nodes), options: { doh } });
    assert.doesNotMatch(source, /^DoH Proxy =/m);
    assert.doesNotMatch(source, /^PROTOCOL,DOH,/m);
    assert.match(source, /^FINAL,FINAL,dns-failed$/m);
    const { config } = await convertSurgeToClash(source, context);
    assert.ok(!config["proxy-groups"].some(({ name }) => name === "DoH Proxy"));
    assert.deepEqual(config.rules.slice(-2), ["MATCH,FINAL", "NETWORK,UDP,REJECT"]);
    for (const [hostname, policy] of [["cloudflare-dns.com", "REJECT"], ["dns.google", "REJECT"], ["dns.alidns.com", "DIRECT"], ["doh.pub", "DIRECT"]]) {
      const rule = `DOMAIN,${hostname},${policy}`;
      assert.ok(source.split("\n").includes(rule));
      assert.ok(config.rules.includes(rule));
      assert.ok(config.rules.indexOf(rule) < config.rules.findIndex((line) => line.startsWith("RULE-SET,")));
    }
  }
});

test("Clash rejects foreign DoH if all IDC nodes are unsupported and retains any compatible IDC member", async () => {
  const input = profile();
  const source = renderSurgeProfile({ ...input, options: { doh: true } });
  for (const keepCompatible of [false, true]) {
    const changed = source.replace("🇭🇰 HK IDC = trojan, hk.example.com, 443, password=TEST_ONLY", "🇭🇰 HK IDC = trojan, hk.example.com, 443, password=TEST_ONLY, unsupported-option=NEVER_LOG_THIS")
      .replace("[Proxy]\n", `[Proxy]\n${keepCompatible ? `🇯🇵 JP IDC = ${vmess}\n` : ""}`)
      .replace("DoH Proxy = smart, 🇭🇰 HK IDC,", `DoH Proxy = smart, 🇭🇰 HK IDC,${keepCompatible ? " 🇯🇵 JP IDC," : ""}`);
    const { config, warnings } = await convertSurgeToClash(changed, context);
    const group = config["proxy-groups"].find(({ name }) => name === "DoH Proxy");
    if (keepCompatible) {
      assert.equal(group.type, "url-test");
      assert.equal(group.hidden, true);
      assert.deepEqual(group.proxies, ["🇯🇵 JP IDC"]);
    } else {
      assert.equal(group, undefined);
      assert.ok(warnings.some((warning) => warning.includes("no compatible DoH proxy; using REJECT")));
    }
    for (const hostname of ["cloudflare-dns.com", "dns.google"]) assert.ok(config.rules.includes(`DOMAIN,${hostname},${keepCompatible ? "DoH Proxy" : "REJECT"}`));
    for (const hostname of ["dns.alidns.com", "doh.pub"]) assert.ok(config.rules.includes(`DOMAIN,${hostname},DIRECT`));
    assert.deepEqual(config.rules.slice(-2), ["MATCH,FINAL", "NETWORK,UDP,REJECT"]);
    assert.doesNotMatch(warnings.join("\n"), /NEVER_LOG_THIS/);
  }
});

test("explicit rendering options preserve protocol behavior across visibility settings", async () => {
  // Exercise optional rendering settings without creating another deployment.
  const deployment = JSON.parse(await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
  const environments = [
    { vars: deployment.vars, origin: "https://atlas.example", token: `ar_${"a".repeat(64)}` },
    { vars: { ...deployment.vars, SHOW_ALL_PROXY_GROUPS: "true" }, origin: "https://atlas.example", token: `ar_${"b".repeat(64)}` },
  ];
  assert.equal(environments[0].vars.SHOW_ALL_PROXY_GROUPS, "false");
  assert.equal(environments[1].vars.SHOW_ALL_PROXY_GROUPS, "true");
  const input = profile();
  for (const doh of [false, true]) for (const tencentOa of [false, true]) for (const wifiAssist of [false, true]) {
    const rendered = [];
    for (const { vars, origin, token } of environments) {
      const requestUrl = `${origin}${vars.SUBSCRIPTION_PATH}`;
      const options = { doh, tencentOa, wifiAssist };
      const showAllGroups = vars.SHOW_ALL_PROXY_GROUPS === "true";
      const source = renderSurgeProfile({ ...input, requestUrl, token, options, showAllGroups });
      const normalizeAddress = (text) => text.replaceAll(requestUrl, "https://profile.example/SUBSCRIPTION").replaceAll(token, "TEST_TOKEN");
      assert.equal(source.match(/^#!MANAGED-CONFIG (\S+)/)[1], buildSubscriptionUrl(requestUrl, token, options));
      assert.match(source, /^block-quic = per-policy$/m);
      assert.match(source, /^FINAL,FINAL,dns-failed$/m);
      const groupSection = source.split("[Proxy Group]\n")[1].split("[Rule]\n")[0];
      assert.equal(/hidden\s*=/i.test(groupSection), !showAllGroups);
      assert.doesNotMatch(source, /policy-priority=/);
      const result = { surge: normalizeAddress(source).replace(/, hidden=true$/gm, "") };
      if (!tencentOa) {
        const { config, warnings } = await convertSurgeToClash(source, { requestUrl, token });
        assert.equal(config["x-clash-block-quic"], "all-proxy");
        assert.deepEqual(config.rules.slice(-2), ["MATCH,FINAL", "NETWORK,UDP,REJECT"]);
        assert.ok(config.proxies.filter(({ type }) => ["vmess", "trojan"].includes(type)).every(({ udp }) => udp === true));
        assert.equal(config["proxy-groups"].some((group) => group.hidden === true), !showAllGroups);
        for (const group of config["proxy-groups"]) delete group.hidden;
        result.clash = normalizeAddress(JSON.stringify(config));
        result.warnings = warnings;
      }
      rendered.push(result);
    }
    assert.deepEqual(rendered[0], rendered[1], `environment drift for doh=${doh}, tencentOa=${tencentOa}, wifiAssist=${wifiAssist}`);
  }
});

test("TUN takes over all port 53 DNS and keeps hijack targets on other ports", async () => {
  const convert = (general) => convertSurgeToClash(`[General]\n${general}[Proxy]\nnode = ${vmess}\n[Rule]\nFINAL,node\n`, context);
  const mapped = await convert("hijack-dns = 8.8.8.8:53, 9.9.9.9, *:5353, 1.1.1.1:5300\n");
  assert.deepEqual(mapped.config.tun, { "dns-hijack": ["any:53", "tcp://any:53", "any:5353", "1.1.1.1:5300"] });
  assert.deepEqual(mapped.warnings, []);
  assert.deepEqual((await convert("")).config.tun, { "dns-hijack": ["any:53", "tcp://any:53"] });
  const invalid = await convert("hijack-dns = 1.1.1.1:5300, [::1]:53\n");
  assert.deepEqual(invalid.config.tun, { "dns-hijack": ["any:53", "tcp://any:53"] });
  assert.deepEqual(invalid.warnings, ["General hijack-dns: invalid value omitted"]);
});

test("GEO data refreshes weekly unless Surge disables GeoIP updates and every GEO file comes from jsDelivr", async () => {
  const convert = (general) => convertSurgeToClash(`[General]\n${general}[Proxy]\nnode = ${vmess}\n[Rule]\nFINAL,node\n`, context);
  const mmdb = "https://cdn.jsdelivr.net/gh/Loyalsoldier/geoip@release/Country-without-asn.mmdb";
  const asn = "https://cdn.jsdelivr.net/gh/Loyalsoldier/geoip@release/GeoLite2-ASN.mmdb";
  // ProjectClash downloads these even though no rule reads them.
  const unused = {
    geoip: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/geoip-lite.dat",
    geosite: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/geosite-lite.dat",
  };
  const defaults = await convert("");
  assert.equal(defaults.config["geo-auto-update"], true);
  assert.equal(defaults.config["geo-update-interval"], 168);
  assert.deepEqual(defaults.config["geox-url"], { ...unused, asn });
  assert.equal(defaults.config["geodata-mode"], undefined);
  assert.deepEqual(defaults.warnings, []);
  const mapped = await convert(`geoip-maxmind-url = ${mmdb}\ndisable-geoip-db-auto-update = false\n`);
  assert.deepEqual(mapped.config["geox-url"], { ...unused, mmdb, asn });
  assert.equal(mapped.config["geodata-mode"], false);
  assert.equal(mapped.config["geo-auto-update"], true);
  assert.deepEqual(mapped.warnings, []);
  const disabled = await convert("disable-geoip-db-auto-update = true\n");
  assert.equal(disabled.config["geo-auto-update"], undefined);
  assert.equal(disabled.config["geo-update-interval"], undefined);
  assert.deepEqual(disabled.config["geox-url"], { ...unused, asn });
  assert.deepEqual(disabled.warnings, []);
  const invalid = await convert("disable-geoip-db-auto-update = NEVER_LOG_THIS\n");
  assert.equal(invalid.config["geo-auto-update"], true);
  assert.deepEqual(invalid.warnings, ["General disable-geoip-db-auto-update: invalid value omitted"]);
});

test("UDP skipped for an outbound without UDP relay falls back like Surge instead of matching later rules", async () => {
  const ss = "ss, ss.example.com, 8388, encrypt-method=aes-128-gcm, password=TEST_ONLY";
  const convert = (general, rules) => convertSurgeToClash(`[General]\n${general}[Proxy]\ntcp-only = ${ss}\nudp-ss = ${ss}, udp-relay=true\nudp-vmess = ${vmess}\n[Proxy Group]\nMixed = select, udp-vmess, tcp-only\nNested = select, Mixed, DIRECT\nCapable = select, udp-ss, udp-vmess, DIRECT\n[Rule]\n${rules}`, context);
  const rules = "DOMAIN,a.example,Nested\nIP-CIDR,192.0.2.0/24,tcp-only,no-resolve\nPROCESS-NAME,Helper (Renderer),Mixed\nDOMAIN,c.example,Capable\nDOMAIN-SUFFIX,d.example,DIRECT\nFINAL,Mixed\n";
  const twins = (fallback) => [
    "DOMAIN,a.example,Nested", `AND,((NETWORK,UDP),(DOMAIN,a.example)),${fallback}`,
    "IP-CIDR,192.0.2.0/24,tcp-only,no-resolve", `AND,((NETWORK,UDP),(IP-CIDR,192.0.2.0/24,no-resolve)),${fallback}`,
    "PROCESS-NAME,Helper (Renderer),Mixed", `PROCESS-NAME,Helper (Renderer),${fallback}`,
    "DOMAIN,c.example,Capable", "DOMAIN-SUFFIX,d.example,DIRECT",
    "MATCH,Mixed", `NETWORK,UDP,${fallback}`,
  ];
  const note = (fallback) => `Rules: 4 rules may select a node without UDP relay; their UDP falls back to ${fallback} as in Surge`;
  const rejected = await convert("", rules);
  assert.deepEqual(rejected.config.rules, twins("REJECT"));
  assert.deepEqual(rejected.warnings, [note("REJECT")]);
  const direct = await convert("udp-policy-not-supported-behaviour = DIRECT\n", rules);
  assert.deepEqual(direct.config.rules, twins("DIRECT"));
  assert.deepEqual(direct.warnings, [note("DIRECT")]);
  const invalid = await convert("udp-policy-not-supported-behaviour = Proxy\n", rules);
  assert.deepEqual(invalid.config.rules, twins("REJECT"));
  assert.deepEqual(invalid.warnings, ["General udp-policy-not-supported-behaviour: invalid value; Surge default REJECT used", note("REJECT")]);
  const capable = await convert("", "DOMAIN,c.example,Capable\nFINAL,udp-vmess\n");
  assert.deepEqual(capable.config.rules, ["DOMAIN,c.example,Capable", "MATCH,udp-vmess"]);
  assert.deepEqual(capable.warnings, []);
});

test("Mihomo sends plain DNS over TCP and bootstraps with IP endpoints", async () => {
  const source = [
    "[General]",
    "dns-server = udp://192.0.2.53:5300, 2001:db8::53, tcp://[2001:db8::54]:5353, resolver.example:8053, tls://198.51.100.53, system",
    "[Host]",
    "app.example = server:192.0.2.54:5353, [2001:db8::55]:5300",
    "[Proxy]",
    `node = ${vmess}`,
    "[Rule]",
    "FINAL,DIRECT",
  ].join("\n");
  const { config } = await convertSurgeToClash(source, context);
  const bootstrap = ["tcp://192.0.2.53:5300", "tcp://[2001:db8::53]", "tcp://[2001:db8::54]:5353"];
  assert.deepEqual(config.dns["default-nameserver"], bootstrap);
  assert.deepEqual(config.dns.nameserver, [...bootstrap, "tcp://resolver.example:8053", "tls://198.51.100.53", "system"]);
  assert.deepEqual(config.dns["proxy-server-nameserver"], config.dns.nameserver);
  assert.deepEqual(config.dns["nameserver-policy"]["app.example"], ["tcp://192.0.2.54:5353", "tcp://[2001:db8::55]:5300"]);
});

test("Host DNS mappings use TCP, preserve suffix depth and omit unsupported values without leaking them", async () => {
  const source = `[Host]\nexample.com = server:223.5.5.5, 119.29.29.29\n*.example.com = server:9.9.9.9\nexample.com = server:8.8.8.8\ninvalid.example = server:999.1.1.1\nsecret.example = script:NEVER_LOG_THIS\n[Proxy]\nnode = trojan, example.com, 443, password=TEST_ONLY\n[Rule]\nFINAL,node\n`;
  const { config, warnings } = await convertSurgeToClash(source, context);
  assert.deepEqual({ ...config.dns["nameserver-policy"] }, { ...dohCanary, "example.com": tcpDnsServers, ".example.com": ["tcp://9.9.9.9"] });
  assert.equal(warnings.length, 2);
  assert.doesNotMatch(warnings.join("\n"), /secret\.example|NEVER_LOG_THIS|999\.1\.1\.1/);
});

test("Host DoH mappings follow the outbound setting and only reuse declared domain-set providers", async () => {
  const source = `[Host]\nDOMAIN-SET:${directUrl} = server:https://dns.alidns.com/dns-query, https://doh.pub/dns-query\nDOMAIN-SET:${directUrl} = server:8.8.8.8\nDOMAIN-SET:https://rules.example.com/unregistered.txt = server:223.5.5.5\nprivate.example = server:https://user:NEVER_LOG_THIS@dns.example.com/dns-query\nunsafe.example = server:https://dns.example.com/dns-query#skip-cert-verify\nhttp.example = server:http://dns.example.com/dns-query\n[Proxy]\nnode = ${vmess}\n[Rule]\nDOMAIN-SET,${directUrl},DIRECT\nFINAL,node\n`;
  const directSource = await ruleSource(["DOMAIN-SET", directUrl]);
  for (const follow of [false, true]) {
    const { config, warnings } = await convertSurgeToClash(`[General]\nencrypted-dns-follow-outbound-mode = ${follow}\n${source}`, context);
    const suffix = follow ? "#RULES" : "";
    assert.deepEqual({ ...config.dns["nameserver-policy"] }, {
      ...dohCanary,
      [`rule-set:${directSource.id}`]: [`https://dns.alidns.com/dns-query${suffix}`, `https://doh.pub/dns-query${suffix}`],
    });
    assert.deepEqual(Object.keys(config["rule-providers"]), [directSource.id]);
    assert.equal(warnings.length, 4);
    assert.doesNotMatch(warnings.join("\n"), /NEVER_LOG_THIS|private\.example|unregistered|skip-cert-verify/);
  }
  const { config, warnings } = await convertSurgeToClash(source.replace(`DOMAIN-SET,${directUrl},DIRECT\n`, ""), context);
  assert.deepEqual({ ...config.dns["nameserver-policy"] }, dohCanary);
  assert.deepEqual(Object.keys(config["rule-providers"]), []);
  assert.equal(warnings.length, 6);
  const genericUrl = "https://rules.example.com/direct.list";
  const ruleSet = await ruleSource(["RULE-SET", genericUrl]);
  const mapped = await convertSurgeToClash(`[Host]\nRULE-SET:${genericUrl} = server:223.5.5.5\nRULE-SET:${directUrl} = server:119.29.29.29\n[Proxy]\nnode = ${vmess}\n[Rule]\nRULE-SET,${genericUrl},DIRECT,no-resolve\nRULE-SET,${directUrl},DIRECT,no-resolve\nFINAL,node\n`, context);
  assert.deepEqual({ ...mapped.config.dns["nameserver-policy"] }, { ...dohCanary, [`rule-set:${ruleSet.id}`]: ["tcp://223.5.5.5"], "rule-set:China": ["tcp://119.29.29.29"] });
  assert.deepEqual(mapped.warnings, []);
});

test("resolved node hostnames are pinned ahead of zslab.ai in Surge Host and Clash hosts", async () => {
  const hosts = new Map([["hk-1.example.com", ["192.0.2.1"]], ["us-1.example.com", ["192.0.2.2", "192.0.2.3"]]]);
  for (const client of ["surge", "clash"]) {
    const source = renderSurgeProfile({ ...profile(), hosts, options: { client } });
    assert.ok(!surgeSections(source).has("script"));
    assert.doesNotMatch(source, /script:/);
    assert.deepEqual(surgeSections(source).get("host").slice(0, 4), [
      "hk-1.example.com = 192.0.2.1", "us-1.example.com = 192.0.2.2, 192.0.2.3",
      "zslab.ai = server:223.5.5.5, 119.29.29.29", "*.zslab.ai = server:223.5.5.5, 119.29.29.29",
    ]);
  }
  const { config, warnings } = await convertSurgeToClash(renderSurgeProfile({ ...profile(), hosts, options: { client: "clash" } }), context);
  assert.deepEqual(config.hosts, { "hk-1.example.com": "192.0.2.1", "us-1.example.com": ["192.0.2.2", "192.0.2.3"] });
  assert.deepEqual([config.dns["nameserver-policy"]["zslab.ai"], config.dns["nameserver-policy"][".zslab.ai"]], [tcpDnsServers, tcpDnsServers]);
  assert.doesNotMatch(warnings.join("\n"), /Section script|Host entry/);
  assert.equal((await convertSurgeToClash(renderSurgeProfile(profile()), context)).config.hosts, undefined);
});

test("smart conversion includes only proxy nodes and retains automatic selection references", async () => {
  const source = `[General]\nproxy-test-url = http://www.gstatic.com/generate_204\n[Proxy]\nnode = trojan, example.com, 443, password=TEST_ONLY\n[Proxy Group]\nbackup = fallback, node\nauto = smart, backup, DIRECT, REJECT, include-all-proxies=true\nProxy = select, auto, backup\n[Rule]\nDOMAIN,dns.google,auto\nFINAL,Proxy\n`;
  const { config, warnings } = await convertSurgeToClash(source, context);
  const auto = config["proxy-groups"].find(({ name }) => name === "auto");
  assert.deepEqual(auto, { name: "auto", type: "url-test", proxies: ["node"], url: "http://www.gstatic.com/generate_204", interval: 120, timeout: 5000, "expected-status": 204, tolerance: 50 });
  assert.deepEqual(config.rules, ["DOMAIN,dns.google,auto", "MATCH,Proxy"]);
  assert.ok(warnings.some((warning) => warning.includes("smart approximated")));
});

test("fallback groups retain exact node names and each user's primary in both clients", async () => {
  const names = ["🇺🇸 US ISP a.b", "🇺🇸 US ISP axb", '🇺🇸 US ISP (a+b)?|^$ "quote":x;y\\z'];
  const state = { nodes: parsePoolNodes(names.map((name, index) => ({ id: `node-${index}`, line: `${name} = ${vmess}` }))),
    users: names.map((_, index) => ({ id: `user-${index}`, enabled: true })) };
  allocateNodes(state, "2026-01-01T00:00:00Z");
  for (const user of state.users) {
    const groups = userGroups(state, user.id);
    const source = renderSurgeProfile({ ...context, groups, nodes: groups.flatMap((group) => group.nodes) });
    const line = source.split("\n").find((line) => line.startsWith("🇺🇸USA-ISP = fallback, "));
    const parts = splitSurgeList(surgeAssignment(line)[1]).slice(1);
    const options = surgeOptions(parts.filter((part) => part.includes("=")));
    const members = parts.filter((part) => !part.includes("="));
    assert.deepEqual(members, groups[0].nodes.map((node) => node.name));
    assert.equal(options.get("interval"), "120");
    assert.equal(options.get("policy-priority"), undefined);
    const { config, warnings } = await convertSurgeToClash(source, context);
    const group = config["proxy-groups"].find(({ name }) => name === "🇺🇸USA-ISP");
    assert.equal(group.type, "fallback");
    assert.deepEqual(group.proxies, members);
    assert.equal(group["policy-priority"], undefined);
    assert.equal(group.tolerance, undefined);
    assert.equal(group.interval, 120);
    assert.ok(warnings.every((warning) => !warning.includes("weighted scoring unavailable")));
    assert.deepEqual(warnings.filter((warning) => /unavailable members|invalid group|cyclic|empty group/.test(warning)), []);
  }
});

test("fallback groups support more nodes than the previous Smart weight limit", async () => {
  const numbers = Array.from({ length: 17 }, (_, index) => index + 1);
  const state = { nodes: parsePoolNodes(["ISP", "WARP", "IDC"].flatMap((type) => numbers.map((number) => ({
    id: `${type}-${number}`, line: `🇺🇸 US ${type} ${number} = ${vmess}`,
  })))), users: [{ id: "user", enabled: true }] };
  allocateNodes(state, "2026-01-01T00:00:00Z");
  const groups = userGroups(state, "user");
  const source = renderSurgeProfile({ ...context, groups, nodes: groups.flatMap((group) => group.nodes), smartPriorityScheme: "geometric-10-from-10000" });
  assert.doesNotMatch(source, /policy-priority=/);
  const { config } = await convertSurgeToClash(source, context);
  for (const name of ["🇺🇸USA-ISP", "🇺🇸USA-WARP", "🇺🇸USA-IDC"]) {
    assert.equal(config["proxy-groups"].find((group) => group.name === name)?.type, "fallback", name);
    assert.equal(config["proxy-groups"].find((group) => group.name === name)?.proxies.length, 17, name);
  }
});

test("production and development render ordered fallback regions and a url-test Auto", async () => {
  const state = { nodes: parsePoolNodes(["ISP", "WARP", "IDC"].flatMap((type) => [1, 2, 3].map((number) => ({
    id: `${type}-${number}`, line: `🇺🇸 US ${type} ${number} = ${vmess}`,
  })))), users: [{ id: "user", enabled: true }] };
  allocateNodes(state, "2026-01-01T00:00:00Z");
  const groups = userGroups(state, "user");
  for (const file of ["wrangler.jsonc", "wrangler.development.jsonc"]) {
    const { vars } = JSON.parse(await readFile(new URL(`../${file}`, import.meta.url), "utf8"));
    assert.equal(vars.SMART_PRIORITY_SCHEME, undefined);
    const requestUrl = `https://atlas.example${vars.SUBSCRIPTION_PATH}`;
    const source = renderSurgeProfile({ ...context, requestUrl, groups, nodes: groups.flatMap((group) => group.nodes),
      showAllGroups: vars.SHOW_ALL_PROXY_GROUPS === "true", repositoryRulesRef: vars.REPOSITORY_RULES_REF });
    assert.match(source, /^test-timeout = 10$/m);
    assert.match(source, /^internet-test-url = http:\/\/bing\.com\/$/m);
    assert.match(source, /^proxy-test-url = https:\/\/cp\.cloudflare\.com\/generate_204$/m);
    assert.doesNotMatch(source, /^RULE-SET,.*update-interval=/m);
    const { config } = await convertSurgeToClash(source, { ...context, requestUrl });
    for (const [name, provider] of Object.entries(config["rule-providers"])) assert.equal(provider.interval, 86400, name);
    for (const name of ["🇺🇸USA-ISP", "🇺🇸USA-WARP", "🇺🇸USA-IDC"]) {
      const line = source.split("\n").find((line) => line.startsWith(`${name} = fallback, `));
      assert.ok(line, `${file} ${name}`);
      const members = splitSurgeList(surgeAssignment(line)[1]).slice(1).filter((part) => !part.includes("="));
      const group = config["proxy-groups"].find((group) => group.name === name);
      assert.equal(group?.type, "fallback", `${file} ${name}`);
      assert.equal(group.interval, 120);
      assert.deepEqual(group.proxies, members);
    }
    assert.doesNotMatch(source, /policy-priority=/);
    assert.match(source, /^Auto = url-test, include-all-proxies=true, interval=120, tolerance=50,/m);
    const auto = config["proxy-groups"].find((group) => group.name === "Auto");
    assert.equal(auto.type, "url-test");
    assert.equal(auto.interval, 120);
    assert.equal(auto.tolerance, 50);
  }
});

test("tenfold smart priorities stay within safe integers and reject larger groups", () => {
  const names = Array.from({ length: 17 }, (_, index) => `node-${index}`);
  const weights = orderedSmartPriority(names.slice(0, 16), "geometric-10").split(";");
  assert.equal(weights.length, 16);
  assert.equal(weights.at(-1), "^node-15$:1000000000000000");
  assert.throws(() => orderedSmartPriority(names, "geometric-10"), /Smart priority exceeds the supported range/);
  const ispWeights = orderedSmartPriority(names.slice(0, 15), "geometric-10-from-100").split(";");
  assert.deepEqual(ispWeights.slice(0, 4).map((entry) => entry.split(":")[1]), ["1", "100", "1000", "10000"]);
  assert.equal(ispWeights.at(-1), "^node-14$:1000000000000000");
  assert.throws(() => orderedSmartPriority(names.slice(0, 16), "geometric-10-from-100"), /Smart priority exceeds the supported range/);
  const backupWeights = orderedSmartPriority(names.slice(0, 13), "geometric-10-from-10000").split(";");
  assert.deepEqual(backupWeights.slice(0, 4).map((entry) => entry.split(":")[1]), ["1", "10000", "100000", "1000000"]);
  assert.equal(backupWeights.at(-1), "^node-12$:1000000000000000");
  assert.throws(() => orderedSmartPriority(names.slice(0, 14), "geometric-10-from-10000"), /Smart priority exceeds the supported range/);
});

test("ordered smart conversion skips unsupported nodes without changing order and rejects other weight formats safely", async () => {
  const source = `[Proxy]\ngood = ${vmess}\nbad = ${vmess}, unsupported-option=NEVER_LOG_THIS\n[Proxy Group]\nranked = smart, bad, good, policy-priority="^bad$:1;^good$:2"\n[Rule]\nFINAL,good`;
  const { config } = await convertSurgeToClash(source, context);
  assert.deepEqual(config["proxy-groups"].map(({ name, type, proxies }) => ({ name, type, proxies })), [{ name: "ranked", type: "fallback", proxies: ["good"] }]);
  for (const weight of [3, 10]) {
    const geometric = await convertSurgeToClash(source.replace("^good$:2", `^good$:${weight}`), context);
    assert.deepEqual(geometric.config["proxy-groups"], config["proxy-groups"]);
  }
  for (const priority of ["^bad$:2;^good$:1", "^bad$:0;^good$:2", "^bad$:NaN;^good$:2", "^bad$:1;^good$:4", "NEVER_LOG_THIS:1"]) {
    const { config, warnings } = await convertSurgeToClash(source.replace("^bad$:1;^good$:2", priority), context);
    assert.deepEqual(config["proxy-groups"], []);
    assert.ok(warnings.some((warning) => warning.includes("invalid group omitted")));
    assert.doesNotMatch(warnings.join("\n"), /NEVER_LOG_THIS|\^bad|\^good/);
  }
});

test("node conversion preserves quoted credentials, VMess transport, TLS verification and common proxy protocols", async () => {
  const fingerprint = "ab".repeat(32);
  const node = convertClashNode(`test = ${vmess}, encrypt-method=chacha20-ietf-poly1305, sni=sni.example.com, server-cert-verify-name=cert.example.com, server-cert-fingerprint-sha256=${fingerprint}, alpn="h2,http/1.1", ws=true, ws-path="/ws?a=1,b=2", ws-headers="Host:ws.example.com|X-Test:a:b", udp-relay=true`);
  assert.equal(node.uuid, uuid);
  assert.equal(node.cipher, "chacha20-poly1305");
  assert.equal(node.alterId, 0);
  assert.equal(node.servername, "sni.example.com");
  assert.equal(node["name-cert-verify"], "cert.example.com");
  assert.equal(node.fingerprint, fingerprint);
  assert.deepEqual(node.alpn, ["h2", "http/1.1"]);
  assert.equal(node["ws-opts"].path, "/ws?a=1,b=2");
  assert.equal(node["ws-opts"].headers["X-Test"], "a:b");
  assert.equal(node.udp, true);
  for (const protocol of ["trojan", "ss", "http", "https", "socks5", "socks5-tls"]) {
    const output = convertClashNode(`node = ${protocol}, [2001:db8::1], 443, password="0001,a=#secret", ${protocol === "ss" ? "encrypt-method=aes-128-gcm, obfs=tls, obfs-host=example.com" : "tfo=true"}`);
    assert.equal(output.password, "0001,a=#secret");
    assert.equal(output.server, "2001:db8::1");
  }
  const yaml = await renderClashProfile('[Proxy]\nnode = trojan, example.com, 443, password="0001,a=#secret"\n[Rule]\nFINAL,node', context);
  assert.equal(parse(yaml).proxies[0].password, "0001,a=#secret");
});

test("UDP relay defaults preserve VMess and Trojan support and explicit opt-outs", () => {
  const values = [vmess, "trojan, node.example.com, 443, password=TEST_ONLY"];
  for (const value of values) {
    assert.equal(convertClashNode(`node = ${value}`).udp, true);
    assert.equal(convertClashNode(`node = ${value}, udp-relay=true`).udp, true);
    assert.equal(convertClashNode(`node = ${value}, udp-relay=false`).udp, false);
    assert.throws(() => convertClashNode(`node = ${value}, udp-relay=invalid`));
  }
  for (const value of ["ss, node.example.com, 443, encrypt-method=aes-128-gcm, password=TEST_ONLY", "socks5, node.example.com, 1080", "socks5-tls, node.example.com, 443"]) {
    assert.equal(convertClashNode(`node = ${value}`).udp, undefined);
    assert.equal(convertClashNode(`node = ${value}, udp-relay=true`).udp, true);
    assert.equal(convertClashNode(`node = ${value}, udp-relay=false`).udp, false);
  }
});

test("VLESS REALITY Vision exports a Mihomo TCP proxy with XUDP and string short IDs", async () => {
  const key = Buffer.alloc(32, 0xfb);
  const line = `node = vless, [2001:db8::1], 8443, username=${uuid}, flow=xtls-rprx-vision, sni=target.example.com, reality-public-key=${key.toString("base64")}`;
  const yaml = await renderClashProfile(`[Proxy]\n${line}, reality-short-id=001234, alpn="h2,http/1.1"\n[Rule]\nFINAL,node`, context);
  assert.deepEqual(parse(yaml).proxies, [{
    name: "node", type: "vless", server: "2001:db8::1", port: 8443, uuid, network: "tcp",
    flow: "xtls-rprx-vision", tls: true, servername: "target.example.com", "client-fingerprint": "chrome",
    "reality-opts": { "public-key": key.toString("base64url"), "short-id": "001234", "support-x25519mlkem768": true },
    alpn: ["h2", "http/1.1"], udp: true, "packet-encoding": "xudp",
  }]);
  const variant = convertClashNode(line.replace("xtls-rprx-vision,", "xtls-rprx-vision-udp443,") + ", udp-relay=false");
  assert.equal(variant.flow, "xtls-rprx-vision");
  assert.equal(variant.udp, false);
  assert.equal(variant["reality-opts"]["short-id"], "");
  assert.equal(convertClashNode(line + ", encryption=none, reality-short-id=")["reality-opts"]["short-id"], "");
});

test("invalid VLESS REALITY settings omit the node and its fallback entry without exposing credentials", async () => {
  const key = Buffer.alloc(32, 3).toString("base64url");
  const line = `bad = vless, node.example.com, 8443, username=${uuid}, flow=xtls-rprx-vision, sni=target.example.com, reality-public-key=${key}`;
  for (const invalid of [
    line.replace(uuid, "NEVER_LOG_THIS"), line.replace("xtls-rprx-vision", "other"),
    line.replace(", sni=target.example.com", ""), line.replace("target.example.com", "off"),
    line.replace(`, reality-public-key=${key}`, ""), line.replace(key, "NEVER_LOG_THIS"),
    line + ", reality-short-id=abc", line + ", reality-short-id=112233445566778899",
    line + ", tls=false", line + ", ws=true", line + ", encryption=unsupported", line + ", sni=other.example.com",
  ]) {
    const source = `[Proxy]\n${invalid}\ngood = ${vmess}\n[Proxy Group]\nbackup = fallback, bad, good\n[Rule]\nFINAL,backup`;
    const { config, warnings } = await convertSurgeToClash(source, context);
    assert.deepEqual(config.proxies.map((node) => node.name), ["good"]);
    assert.deepEqual(config["proxy-groups"][0].proxies, ["good"]);
    assert.ok(warnings.some((warning) => warning.includes("node omitted")));
    assert.doesNotMatch(warnings.join("\n"), /NEVER_LOG_THIS|reality-public-key|target\.example\.com/);
  }
});

test("QUIC blocking uses ProjectClash's final-outbound setting without replacing UDP support or routing", async () => {
  const source = `[Proxy]\nnode = ${vmess}\n[Proxy Group]\nAIProxy = select, node, DIRECT\nDirectFirst = select, DIRECT, node\n[Rule]\nDOMAIN-SUFFIX,local,DIRECT\nDOMAIN-SUFFIX,claude.ai,AIProxy\nFINAL,DirectFirst`;
  const baseline = await convertSurgeToClash(source, context);
  assert.equal(baseline.config["x-clash-block-quic"], undefined);
  // ProjectClash has no adaptive mode; Surge's per-policy default for proxies is closest to all-proxy.
  for (const [mode, expected] of [["all-proxy", "all-proxy"], ["all", "all"], ["always-allow", "always-allow"], ["per-policy", "all-proxy"]]) {
    const { config, warnings } = await convertSurgeToClash(`[General]\nblock-quic = ${mode}\n${source}`, context);
    assert.equal(config["x-clash-block-quic"], expected);
    const { "x-clash-block-quic": unused, ...rest } = config;
    assert.deepEqual(rest, baseline.config);
    assert.equal(config.proxies[0].udp, true);
    assert.ok(warnings.some((warning) => warning.includes("ProjectClash")));
    assert.equal(warnings.some((warning) => warning.includes("adaptive mode approximated by all-proxy")), mode === "per-policy");
    assert.ok(!warnings.some((warning) => warning.includes("unsupported setting omitted")));
    const yaml = parse(await renderClashProfile(`[General]\nblock-quic = ${mode}\n${source}`, context));
    assert.equal(yaml["x-clash-block-quic"], expected);
  }
  const { config, warnings } = await convertSurgeToClash(`[General]\nblock-quic = NEVER_LOG_THIS\n${source}`, context);
  assert.deepEqual(config, baseline.config);
  assert.ok(warnings.some((warning) => warning.includes("block-quic")));
  assert.doesNotMatch(warnings.join("\n"), /NEVER_LOG_THIS/);
});

test("node defaults retain Surge handshakes and explicit TCP Fast Open settings", () => {
  const plain = `node = vmess, node.example.com, 443, username=${uuid}, vmess-aead=true`;
  const node = convertClashNode(plain);
  assert.equal(node.cipher, "aes-128-gcm");
  assert.equal(node.alterId, 0);
  assert.equal(node.tls, undefined);
  assert.equal(node.network, undefined);
  assert.equal(node["skip-cert-verify"], undefined);
  assert.throws(() => convertClashNode(plain.replace(", vmess-aead=true", "")));
  assert.equal(convertClashNode(`${plain}, ws=true`)["ws-opts"].path, "/");
  for (const value of [vmess, "trojan, node.example.com, 443, password=TEST_ONLY", "https, node.example.com, 443", "socks5-tls, node.example.com, 443"]) {
    assert.equal(convertClashNode(`node = ${value}, tfo=true`).tfo, true);
    assert.equal(convertClashNode(`node = ${value}, tfo=false`).tfo, false);
    assert.throws(() => convertClashNode(`node = ${value}, tfo=invalid`));
    assert.throws(() => convertClashNode(`node = ${value}, sni=off`));
  }
});

test("per-node testing overrides are reported without exposing their values", async () => {
  const source = `[Proxy]\nnode = ${vmess}, test-url=https://NEVER_LOG_THIS.example/, test-timeout=7\n[Rule]\nFINAL,node`;
  const { config, warnings } = await convertSurgeToClash(source, context);
  assert.equal(config.proxies.length, 1);
  assert.ok(warnings.some((warning) => warning.includes("test-url")));
  assert.ok(warnings.some((warning) => warning.includes("test-timeout")));
  assert.doesNotMatch(warnings.join("\n"), /NEVER_LOG_THIS/);
});

test("automatic groups preserve Surge defaults and distinguish latency filters from test timeouts", async () => {
  const source = `[Proxy]\nnode = ${vmess}\n[Proxy Group]\nbackup = fallback, node\nauto = url-test, node\nexplicit = url-test, node, interval=300, tolerance=0, timeout=1, url=https://NEVER_LOG_THIS.example/\n[Rule]\nFINAL,backup`;
  for (const general of ["", "[General]\ntest-timeout = 9\nproxy-test-url = https://test.example/\n"]) {
    const { config, warnings } = await convertSurgeToClash(general + source, context);
    const [backup, auto, explicit] = config["proxy-groups"];
    assert.equal(backup.interval, 600);
    assert.equal(auto.interval, 600);
    assert.equal(auto.tolerance, 100);
    assert.equal(backup.tolerance, undefined);
    assert.equal(explicit.interval, 300);
    assert.equal(explicit.tolerance, 0);
    for (const group of [backup, auto, explicit]) {
      assert.equal(group.url, general ? "https://test.example/" : "http://bing.com/");
      assert.equal(group.timeout, general ? 9000 : 5000);
    }
    assert.ok(warnings.some((warning) => warning.includes("latency filter")));
    assert.ok(warnings.some((warning) => warning.includes("legacy url")));
    assert.doesNotMatch(warnings.join("\n"), /NEVER_LOG_THIS/);
  }
  for (const value of ["-1", "NaN", "1.5"]) {
    const { config } = await convertSurgeToClash(source.replace("tolerance=0", `tolerance=${value}`), context);
    assert.ok(!config["proxy-groups"].some((group) => group.name === "explicit"));
  }
});

test("health checks expect HTTP 204 only from generate_204 test URLs", async () => {
  const source = `[Proxy]\nnode = ${vmess}\n[Proxy Group]\nbackup = fallback, node\nauto = url-test, node\nranked = smart, node\nmanual = select, node\n[Rule]\nFINAL,manual`;
  for (const [url, expected] of [
    ["http://www.gstatic.com/generate_204", 204],
    ["https://cp.cloudflare.com/generate_204?probe=1", 204],
    ["https://www.apple.com/library/test/success.html", undefined],
    ["http://example.com/generate_204/page", undefined],
    ["not a url", undefined],
    [undefined, undefined],
  ]) {
    const { config } = await convertSurgeToClash(`${url ? `[General]\nproxy-test-url = ${url}\n` : ""}${source}`, context);
    assert.deepEqual(config["proxy-groups"].map(({ name }) => name), ["backup", "auto", "ranked", "manual"]);
    for (const group of config["proxy-groups"]) {
      assert.equal(group["expected-status"], group.type === "select" ? undefined : expected, `${group.name}: ${url}`);
    }
  }
});

test("LAN expansion includes local domains and special networks without changing DNS resolution flags", async () => {
  for (const suffix of ["", ",no-resolve"]) {
    const warnings = [];
    const { rules } = await convertClashRules([`RULE-SET,LAN,DIRECT${suffix}`, "FINAL,DIRECT"], new Set(["DIRECT"]), context.requestUrl, context.token, (warning) => warnings.push(warning));
    assert.equal(rules[0], "DOMAIN-SUFFIX,local,DIRECT");
    for (const network of ["0.0.0.0/8", "192.0.0.0/24", "192.0.2.0/24", "224.0.0.0/4", "192.168.0.0/16"]) {
      assert.ok(rules.includes(`IP-CIDR,${network},DIRECT${suffix}`));
    }
    assert.ok(rules.includes(`IP-CIDR6,fe80::/10,DIRECT${suffix}`));
    assert.equal(rules.at(-1), "MATCH,DIRECT");
    assert.deepEqual(warnings, []);
  }
});

test("underlying-proxy becomes dialer-proxy only through a converted node that dials directly", async () => {
  const source = `[Proxy]\nhop = ${vmess}\nvia-hop = ${vmess}, underlying-proxy=hop\nvia-group = ${vmess}, underlying-proxy=Group\nvia-missing = ${vmess}, underlying-proxy=NEVER_LOG_THIS\nvia-chain = ${vmess}, underlying-proxy=via-hop\n[Proxy Group]\nGroup = select, hop, via-group\n[Rule]\nFINAL,Group\n`;
  const { config, warnings } = await convertSurgeToClash(source, context);
  assert.deepEqual(config.proxies.map((node) => [node.name, node["dialer-proxy"]]), [["hop", undefined], ["via-hop", "hop"]]);
  assert.deepEqual(config["proxy-groups"], [{ name: "Group", type: "select", proxies: ["hop"] }]);
  assert.deepEqual(warnings.filter((warning) => warning.includes("underlying-proxy")), [3, 4, 5].map((entry) =>
    `Proxy entry ${entry}: underlying-proxy must be a converted node without its own underlying-proxy; node omitted`));
  assert.doesNotMatch(warnings.join("\n"), /NEVER_LOG_THIS/);
});

test("policy-regex-filter only filters included proxies and invalid expressions are omitted safely", async () => {
  const source = `[Proxy]
Excluded = ${vmess}
Excluded backup = ${vmess}
Internet = ${vmess}
[Proxy Group]
Auto = smart, include-all-proxies=true, policy-regex-filter=^(?!Excluded$).*
Manual = select, Excluded, include-all-proxies=true, policy-regex-filter=^(?!Excluded$).*
Explicit = select, Excluded, policy-regex-filter=^(?!Excluded$).*
[Rule]
FINAL,Manual
`;
  const { config } = await convertSurgeToClash(source, context);
  assert.deepEqual(config["proxy-groups"].map(({ name, proxies }) => ({ name, proxies })), [
    { name: "Auto", proxies: ["Excluded backup", "Internet"] },
    { name: "Manual", proxies: ["Excluded", "Excluded backup", "Internet"] },
    { name: "Explicit", proxies: ["Excluded"] },
  ]);
  const invalid = await convertSurgeToClash(source.replace("[Rule]", "Invalid = select, Internet, include-all-proxies=true, policy-regex-filter=[NEVER_LOG_THIS\n[Rule]"), context);
  assert.deepEqual(invalid.config, config);
  assert.ok(invalid.warnings.some((warning) => warning.includes("invalid group omitted")));
  assert.doesNotMatch(invalid.warnings.join("\n"), /NEVER_LOG_THIS/);
});

test("unsupported nodes, empty groups, cycles and dangling rules are removed without exposing values in warnings", async () => {
  const source = `[General]\nnew-setting = NEVER_LOG_THIS\n[Proxy]\ngood = trojan, example.com, 443, password=NEVER_LOG_THIS\nbad = ${vmess}, unknown-auth=NEVER_LOG_THIS\n[Proxy Group]\nempty = fallback, bad\ncycle1 = select, cycle2\ncycle2 = select, cycle1\nmain = select, empty, cycle1, good, DIRECT, REJECT\n[Rule]\nDOMAIN,secret.example,empty\nNEW-RULE,NEVER_LOG_THIS,main\nFINAL,main,dns-failed\n[Script]\nsecret = NEVER_LOG_THIS\n`;
  const { config, warnings } = await convertSurgeToClash(source, context);
  assert.deepEqual(config.proxies.map(({ name }) => name), ["good"]);
  assert.deepEqual(config["proxy-groups"], [{ name: "main", type: "select", proxies: ["good", "DIRECT", "REJECT"] }]);
  assert.deepEqual(config.rules, ["MATCH,main"]);
  assert.doesNotMatch(warnings.join("\n"), /NEVER_LOG_THIS|secret\.example/);
  for (const value of ["snell, example.com, 443, psk=TEST_ONLY", vmess.replace("vmess-aead=true", "vmess-aead=false"), `${vmess}, skip-cert-verify=invalid`, "__proto__, example.com, 443"]) {
    await assert.rejects(convertSurgeToClash(`[Proxy]\nbad = ${value}\n[Rule]\nFINAL,DIRECT`, context), (error) => error.status === 422);
  }
});

test("new supported settings and rules flow from Surge without editing a Clash template", async () => {
  const source = `[General]\ndns-server = 9.9.9.9\nipv6 = true\nread-etc-hosts = false\n[Proxy]\nnode = trojan, example.com, 443, password=TEST_ONLY\n[Rule]\nDOMAIN-SUFFIX,new.example,DIRECT\nDEST-PORT,123,REJECT\nFINAL,node\n`;
  const { config } = await convertSurgeToClash(source, context);
  assert.deepEqual(config.dns.nameserver, ["tcp://9.9.9.9"]);
  assert.deepEqual(config.dns["proxy-server-nameserver"], ["tcp://9.9.9.9"]);
  assert.equal(config.ipv6, true);
  assert.equal(config.dns["use-system-hosts"], false);
  assert.deepEqual(config.rules, ["DOMAIN-SUFFIX,new.example,DIRECT", "DST-PORT,123,REJECT", "MATCH,node"]);
});

test("policy icons preserve group members, visibility and rules across supported group types", async () => {
  const icon = "https://icons.example.com/brand.png?size=144,144";
  const source = `[Proxy]\nnode = trojan, example.com, 443, password=TEST_ONLY\n[Proxy Group]\nmain = select, backup, auto, DIRECT, icon-url="${icon}"\nbackup = fallback, node, DIRECT, icon-url="${icon}", hidden=true\nauto = url-test, node, icon-url="${icon}"\n[Rule]\nDOMAIN-SUFFIX,example.com,backup\nFINAL,main\n`;
  const { config, warnings } = await convertSurgeToClash(source, context);
  const plain = await convertSurgeToClash(source.replaceAll(`, icon-url="${icon}"`, ""), context);
  const { "proxy-groups": groups, ...rest } = config;
  assert.equal(groups.length, 3);
  for (const group of groups) assert.equal(group.icon, icon);
  assert.deepEqual(groups.map(({ icon: unused, ...group }) => group), plain.config["proxy-groups"]);
  assert.deepEqual(rest, Object.fromEntries(Object.entries(plain.config).filter(([key]) => key !== "proxy-groups")));
  assert.deepEqual(warnings, plain.warnings);
});

test("remote rule conversion filters unsupported syntax and domain sets without inventing a catch-all", () => {
  const result = convertClashRuleSet("# comment\nDOMAIN-SUFFIX,example.com\nIP-CIDR,192.0.2.0/24,no-resolve\nDEST-PORT,443\nUSER-AGENT,TEST_ONLY\nRULE-SET,https://example.com/nested\nFINAL,DIRECT\n");
  assert.match(result, /3 unsupported rule entries omitted/);
  assert.match(result, /DST-PORT,443/);
  assert.doesNotMatch(result, /USER-AGENT|RULE-SET|FINAL|MATCH|TEST_ONLY/);
  assert.equal(convertClashRuleSet(".example.com\nexact.example\ninvalid,entry", "DOMAIN-SET"), "# AtlasRouter: 1 unsupported rule entries omitted\nDOMAIN-SUFFIX,example.com\nDOMAIN,exact.example\n");
});

test("rule sources use stable ids, preserve intervals, and reject arbitrary unregistered destinations", async () => {
  const source = await ruleSource(["RULE-SET", "https://rules.example.com/source.list"]);
  assert.deepEqual(await ruleSource(["RULE-SET", source.url]), source);
  assert.notEqual((await ruleSource(["DOMAIN-SET", source.url])).id, source.id);
  assert.equal(await findClashRuleSource(`${source.id}.txt`), null);
  assert.equal(await findClashRuleSource("https://rules.example.com/source.list"), null);
  for (const url of ["http://example.com/rules", "https://localhost/a", "https://127.0.0.1/a", "https://user:pass@example.com/a"]) assert.equal(await ruleSource(["RULE-SET", url]), null);
  const { providers } = await convertClashRules([`RULE-SET,${source.url},DIRECT,update-interval=600`, "FINAL,DIRECT"], new Set(["DIRECT"]), context.requestUrl, context.token, () => {});
  assert.equal(providers[source.id].interval, 600);
  assert.equal(providers[source.id].url, `${context.requestUrl}/rules/${source.id}.txt?token=${context.token}`);
});

test("repository rule sets are fetched directly without a token; lookalike sources keep the converter", async () => {
  const lookalikes = [
    "https://cdn.jsdelivr.net/gh/someone/AtlasRouter@master/surge/rule-sets/WeChat.list",
    "https://cdn.jsdelivr.net/gh/jarieshan/AtlasRouter@master/surge/rules.list",
    "https://cdn.jsdelivr.net/gh/jarieshan/AtlasRouter@master/surge/rule-sets/WeChat.list?token=x",
    "https://fastly.jsdelivr.net/gh/jarieshan/AtlasRouter@master/surge/rule-sets/WeChat.list",
  ];
  const lines = [`RULE-SET,${wechatUrl},WeChat,no-resolve`, `DOMAIN-SET,${customDirectUrl},DIRECT`, ...lookalikes.map((url) => `RULE-SET,${url},DIRECT`), "FINAL,DIRECT"];
  const { providers } = await convertClashRules(lines, new Set(["DIRECT", "WeChat"]), context.requestUrl, context.token, assert.fail);
  const wechat = await ruleSource(["RULE-SET", wechatUrl]);
  assert.deepEqual(providers[wechat.id], { type: "http", behavior: "classical", format: "text", url: wechatUrl, interval: 86400 });
  for (const parts of [["DOMAIN-SET", customDirectUrl], ...lookalikes.map((url) => ["RULE-SET", url])]) {
    const source = await ruleSource(parts);
    assert.equal(providers[source.id].url, `${context.requestUrl}/rules/${source.id}.txt?token=${context.token}`);
  }
});

test("native MagicRule providers retain flags and intervals and only map the relay's registered Surge lists", async () => {
  const surge = magicRuleUrl("OpenAI", "surge", context.requestUrl);
  const fallbackSources = [
    ["RULE-SET", surge.replace("atlas.example", "other.example")],
    ["RULE-SET", surge.replace("/AtlasRouter/", "/AtlasRouter-Dev/")],
    ["RULE-SET", surge.replace("OpenAI", "Unregistered")],
    ["RULE-SET", `${surge}?private=TEST_ONLY`],
    ["RULE-SET", `${surge}?dev=1`],
    ["RULE-SET", magicRuleUrl("OpenAI", "mihomo", context.requestUrl)],
    ["RULE-SET", "https://magicrule.pages.dev/data/_shared/artifacts/OpenAI_rules_0123456789abcdef.list"],
    ["DOMAIN-SET", surge],
  ];
  const { providers, rules } = await convertClashRules([
    `RULE-SET,${surge},DIRECT,no-resolve,update-interval=600`,
    `RULE-SET,${surge},REJECT,update-interval=600`,
    ...fallbackSources.map((parts) => `${parts.join(",")},DIRECT`),
    "FINAL,DIRECT",
  ], new Set(["DIRECT", "REJECT"]), context.requestUrl, context.token, assert.fail);
  assert.equal(providers.OpenAI.interval, 600);
  assert.equal(providers.OpenAI.url, magicRuleUrl("OpenAI", "mihomo", context.requestUrl));
  assert.equal(providers.OpenAI.format, "yaml");
  assert.ok(rules.includes("RULE-SET,OpenAI,DIRECT,no-resolve"));
  assert.ok(rules.includes("RULE-SET,OpenAI,REJECT"));
  assert.equal(Object.keys(providers).length, 1 + fallbackSources.length);
  for (const parts of fallbackSources) {
    const source = await ruleSource(parts);
    assert.equal(providers[source.id].url, `${context.requestUrl}/rules/${source.id}.txt?token=${context.token}`);
  }
});

test("rule downloads are bounded, never forward credentials, and redact upstream errors", async () => {
  const source = { url: "https://rules.example.com/rules.list", kind: "RULE-SET" };
  const result = await downloadClashRuleSet(source, async (url, options) => {
    assert.equal(url, source.url);
    assert.equal(options.redirect, "manual");
    assert.deepEqual(Object.keys(options.headers).sort(), ["accept", "user-agent"]);
    return new Response("DOMAIN,example.com\nUSER-AGENT,unsupported");
  });
  assert.match(result, /1 unsupported rule entries omitted/);
  for (const fetcher of [
    async () => new Response(null, { status: 302, headers: { location: "https://internal.local" } }),
    async () => new Response("<html>private data</html>"),
    async () => new Response("x".repeat(4 * 1024 * 1024 + 1)),
    async () => { throw new Error("NEVER_LOG_THIS"); },
  ]) await assert.rejects(downloadClashRuleSet(source, fetcher), (error) => error.status === 502 && !error.message.includes("NEVER_LOG_THIS"));
});

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import { McpServer } from "@modelcontextprotocol/server";
import type { ServerConfig } from "../src/config.js";
import { EosClient } from "../src/eos/client.js";
import type { EosContext } from "../src/eos/context.js";
import { EosListener } from "../src/eos/listener.js";
import { buildUpdateCommand, formatCliLevel } from "../src/eos/programming.js";
import { syncShowTargets } from "../src/eos/sync.js";
import type { EosTcpLink } from "../src/eos/tcp-link.js";
import { registerTools } from "../src/tools/index.js";
import { createHarness, invokeTool, isToolError, makeTestConfig, parseToolJson } from "./harness.js";
import { replayOscMessages } from "./replay-osc.js";

type Msg = { address: string; args: unknown[] };

/** Real client + listener over a fake TCP link; desk() answers each message after a short delay. */
function createDesk(
  desk: (address: string, args: unknown[]) => Msg[] | undefined,
  config: Partial<ServerConfig> = {}
) {
  const cfg = makeTestConfig({ protocol: "tcp", requireConfirm: false, allowLive: true, ...config });
  const link = new EventEmitter() as EventEmitter & { send: EosTcpLink["send"] };
  const sent: Msg[] = [];
  const listener = new EosListener(cfg);
  link.send = async (address, ...args) => {
    sent.push({ address, args });
    const replies = desk(address, args);
    // Delivered together, like messages sharing one TCP chunk.
    if (replies) setTimeout(() => replayOscMessages(listener, replies), 5);
  };
  const client = new EosClient(cfg, link as unknown as EosTcpLink);
  const ctx: EosContext = { config: cfg, client, listener, cueFireLog: [] };
  const server = new McpServer({ name: "test", version: "0" });
  registerTools(server, ctx);
  return { server, ctx, client, listener, link, sent };
}

const cmd = (text: string): Msg => ({ address: "/eos/out/cmd", args: [text] });
const lines = (sent: Msg[]) => sent.filter((m) => m.address === "/eos/newcmd").map((m) => String(m.args[0]));

describe("live-output safety", () => {
  it("set_xyz_focus from Blind needs allow_live", async () => {
    const { server, client } = createHarness({ consoleMode: "blind" });
    const args = { channels: [1], x: 0, y: 0, z: 0, intensity: 5, confirm: true };
    assert.equal(isToolError(await invokeTool(server, "set_xyz_focus", args)), true);
    assert.equal(client.sent.length, 0);
    await invokeTool(server, "set_xyz_focus", { ...args, allow_live: true });
    assert.equal(client.sent.at(-1)?.args[0], "Chan 1 @ 05 Enter");
  });

  it("pads single-digit levels", async () => {
    assert.deepEqual([0, 1, 9, 9.6, 10, 100].map(formatCliLevel), ["0", "01", "09", "10", "10", "100"]);
    const { server, client } = createHarness({ consoleMode: "blind" });
    await invokeTool(server, "channel_set_dmx", { channel: 3, dmx: 13, confirm: true });
    assert.equal(client.sent.at(-1)?.args[0], "Chan 3 @ 05 Enter");
    await invokeTool(server, "park", { channel: 3, level: 5, confirm: true });
    assert.equal(client.sent.at(-1)?.args[0], "Chan 3 @ 05 Park Enter");
  });

  it("sneak with only a time keeps the open selection", async () => {
    const { server, client } = createHarness({ consoleMode: "blind" });
    await invokeTool(server, "sneak", { time: 3, confirm: true });
    assert.deepEqual(client.sent, [{ address: "/eos/cmd", args: ["Sneak Time 3 Enter"] }]);
  });

  it("unpark sends nothing for channels not known to be parked", async () => {
    const { server, client } = createHarness({ consoleMode: "blind" });
    assert.equal(isToolError(await invokeTool(server, "unpark", { channel: 5, confirm: true })), true);
    assert.equal(client.sent.length, 0);
  });

  it("unpark doesn't confirm or claim success when Eos doesn't ask", async () => {
    const { server, client, listener } = createHarness({ consoleMode: "blind" });
    listener.getState().parkedChannels = [5];
    assert.equal(isToolError(await invokeTool(server, "unpark", { channel: 5, confirm: true })), true);
    assert.equal(client.sent.length, 1);
    assert.deepEqual(listener.getState().parkedChannels, [5]);
  });

  it("stop_effect refuses an effect plus channels", async () => {
    const { server, client } = createHarness({ consoleMode: "blind" });
    const result = await invokeTool(server, "stop_effect", { effect: 901, from: 1, thru: 4, confirm: true });
    assert.equal(isToolError(result), true);
    assert.equal(client.sent.length, 0);
  });

  it("get_channel_parameters is gated like a write", async () => {
    const { server, client } = createHarness({ consoleMode: "live" });
    assert.equal(isToolError(await invokeTool(server, "get_channel_parameters", { channel: 1 })), true);
    assert.equal(client.sent.length, 0);
  });
});

describe("cue recording and updating", () => {
  it("record_cue with a label needs cueList, and labels the part it recorded", async () => {
    const { server, client } = createHarness({ consoleMode: "blind" });
    const args = { cue: 5, label: "Dawn", confirm: true, refresh_cache: false };
    assert.equal(isToolError(await invokeTool(server, "record_cue", args)), true);
    assert.equal(client.sent.length, 0);
    await invokeTool(server, "record_cue", { ...args, cueList: 2 });
    assert.equal(client.sent.at(-1)?.address, "/eos/set/cue/2/5/label");
    await invokeTool(server, "record_cue", { ...args, cueList: 2, part: 3 });
    assert.equal(client.sent.at(-1)?.args[0], "Cue 2 / 5 Part 3 Label Dawn Enter");
  });

  it("update scope toggles only when it differs from the desk default", () => {
    const build = (scope: "track" | "cue_only" | "all", deskDefault?: "track" | "cue_only") =>
      buildUpdateCommand({ target: "cue", number: 5, cueList: 1, scope, deskDefault });
    assert.equal(build("track"), "Update Cue 1 / 5");
    assert.equal(build("cue_only"), "Update Cue_Only/Track Cue 1 / 5");
    assert.equal(build("track", "cue_only"), "Update Cue_Only/Track Cue 1 / 5");
    assert.equal(build("cue_only", "cue_only"), "Update Cue 1 / 5");
    assert.throws(() => build("all"));
  });

  it("go_to_cue ignores another list's fire event", async () => {
    const fire = (path: string): Msg => ({ address: `/eos/out/event/cue/${path}/fire`, args: [] });
    const { server } = createDesk((address) => (address === "/eos/newcmd" ? [fire("3/7"), fire("1/10")] : undefined));
    const body = parseToolJson<{ fired: unknown }>(await invokeTool(server, "go_to_cue", { cueList: 1, cue: 10 }));
    assert.deepEqual(body.fired, { cueList: 1, cue: "10" });
  });
});

describe("cache honesty", () => {
  it("drops the old show's cues and patch when a show loads", () => {
    const listener = new EosListener(makeTestConfig());
    const state = listener.getState();
    state.cues["1/5"] = { cueList: 1, number: "5" } as (typeof state.cues)[string];
    state.syncStatus.cuesAt["1"] = "earlier";
    replayOscMessages(listener, [{ address: "/eos/out/event/show/loaded", args: ["/new.esf3d"] }]);
    assert.deepEqual(state.cues, {});
    assert.deepEqual(state.syncStatus.cuesAt, {});
  });

  it("get_cues says when a list was never synced", async () => {
    const { server } = createHarness();
    const body = parseToolJson<{ lastSyncedAt: unknown; hint: string }>(await invokeTool(server, "get_cues", { cueList: 1 }));
    assert.equal(body.lastSyncedAt, null);
    assert.match(body.hint, /cues: \[1\]/);
  });

  it("removes deleted cues on sync, but keeps the old ones if the sync fails", async () => {
    let answer = true;
    const { client, listener } = createDesk((address, args) =>
      answer && address === "/eos/get/cue/1/index" && args[0] === 0
        ? [{ address: "/eos/out/get/cue/1/6/0/list/0/3", args: [0, "u", "Six"] }]
        : undefined
    );
    const state = listener.getState();
    state.cues["1/5"] = { cueList: 1, number: "5" } as (typeof state.cues)[string];
    const options = { groups: false, cueLists: false, presets: false, palettes: false, subscribe: false, cues: [1], timeoutMs: 50 };
    await syncShowTargets(client, listener, options);
    const numbers = () => Object.values(state.cues).map((c) => c.number);
    assert.deepEqual(numbers(), ["6"]);
    answer = false;
    await assert.rejects(syncShowTargets(client, listener, options));
    assert.deepEqual(numbers(), ["6"]);
  });

  it("keeps macro text when both replies share one chunk", async () => {
    const { client, listener } = createDesk((address) => {
      if (address === "/eos/get/macro/count") return [{ address: "/eos/out/get/macro/count", args: [1] }];
      if (address === "/eos/get/macro/index") {
        return [
          { address: "/eos/out/get/macro/7/list/0/4", args: [0, "u", "Reset", ""] },
          { address: "/eos/out/get/macro/7/text/list/0/3", args: [0, "u", "Go_To_Cue Out"] },
        ];
      }
    });
    await syncShowTargets(client, listener, {
      groups: false, cueLists: false, presets: false, palettes: false, subscribe: false, extras: ["macro"],
    });
    assert.equal(listener.getState().extraTargets.macro?.["7"]?.details.text, "Go_To_Cue Out");
  });
});

describe("effect tools read fresh prompts", () => {
  const FOCUS = "BLIND: Effect  901 : ";

  it("create_effect waits for Create Type instead of trusting the old prompt", async () => {
    const { server, listener, sent } = createDesk((address, args) => {
      if (address === "/eos/newcmd" && args[0] === "Effect 950 Enter") return [cmd(FOCUS), cmd("BLIND: Create Type")];
      if (address === "/eos/key/linear") return [cmd("BLIND: Effect  950 : ")];
      if (address === "/eos/newcmd") return [cmd("BLIND: Effect  950 : "), cmd(`BLIND: ${args[0]} #`)];
    });
    replayOscMessages(listener, [cmd(FOCUS)]);
    const body = parseToolJson<{ ok: boolean; confirmed: boolean }>(
      await invokeTool(server, "create_effect", { effect: 950, type: "linear", cycleTime: 5 })
    );
    assert.equal(body.ok, true);
    assert.equal(body.confirmed, true);
    assert.deepEqual(lines(sent), ["Effect 950 Enter", "Effect 950 CycleTime 5 Enter"]);
  });

  it("an old error on the line isn't reported for a new command", async () => {
    const { server, listener } = createDesk((address) => (address === "/eos/newcmd" ? [cmd("LIVE: Chan 1 Effect 2 #")] : undefined));
    replayOscMessages(listener, [cmd("LIVE: Foo Error: Syntax Error")]);
    assert.equal(isToolError(await invokeTool(server, "apply_effect", { effect: 2, channel: 1 })), false);
  });

  it("keeps other calls on their own user while an effect is being edited", async () => {
    const { server, client, sent, ctx } = createDesk(
      (address) => {
        if (address === "/eos/key/open_effect_blind") return [cmd(FOCUS)];
        if (address === "/eos/newcmd") return [cmd("BLIND: Effect 950 CycleTime 5 #")];
      },
      { userId: 5 }
    );
    const edit = invokeTool(server, "set_effect_timing", { effect: 950, cycleTime: 5 });
    const other = client.send("/eos/newcmd", "Chan 1 @ 50 Enter");
    await Promise.all([edit, other]);
    const wire = sent.map((m) => `${m.address} ${m.args[0]}`);
    assert.equal(ctx.config.userId, 5);
    assert.ok(wire.indexOf("/eos/newcmd Effect 950 CycleTime 5 Enter") >= 0, wire.join(" | "));
    assert.deepEqual(wire.slice(-2), ["/eos/user 5", "/eos/user/5/newcmd Chan 1 @ 50 Enter"]);
  });
});

describe("client and 3D readback", () => {
  it("announces the OSC user again after the TCP link closes", async () => {
    const { client, link, sent } = createDesk(() => undefined, { userId: 5 });
    await client.send("/eos/ping");
    await client.send("/eos/ping");
    link.emit("close");
    await client.send("/eos/ping");
    assert.equal(sent.filter((m) => m.address === "/eos/user").length, 2);
  });

  it("set_fixture_3d checks orientation only when it was sent, and needs a real readback", async () => {
    const run = async (args: unknown[], fixture: Record<string, unknown>) => {
      const { server } = createDesk((address) =>
        address.startsWith("/eos/get/patch/")
          ? [{ address: "/eos/out/get/patch/1/1/augment3d/position", args }]
          : undefined
      );
      const result = await invokeTool(server, "set_fixture_3d", { fixtures: [{ channel: 1, position: [1, 2, 3], ...fixture }] });
      return parseToolJson<{ ok: boolean }>(result).ok;
    };
    assert.equal(await run([0, "u", 1, 2, 3, 0, 0, 90], {}), true);
    assert.equal(await run([0, "u", 1, 2, 3, 0, 0, 90], { orientation: [0, 0, 0] }), false);
    assert.equal(await run([0, "u"], {}), false);
  });
});

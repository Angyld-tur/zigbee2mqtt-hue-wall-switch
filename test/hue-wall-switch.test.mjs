import assert from "node:assert/strict";
import {beforeEach, test} from "node:test";

import HueWallSwitch, {parseEntry, SWITCHES} from "../hue-wall-switch.mjs";

const SWITCH = "hallway-wall-switch";
const TARGET = "hallway-lights";
const PRESS = 0;
const HOLD = 1;
const SHORT_RELEASE = 2;
const LONG_RELEASE = 3;

let ext;
let sent;
let states;
let clock;
let tsn;
let warnings;

// Minimal stand-ins for the Zigbee2MQTT objects the extension uses. Sent ON/OFF commands update the
// target state the way Zigbee2MQTT's optimistic state handling does.
beforeEach(async () => {
    sent = [];
    states = {[TARGET]: {state: "OFF", brightness: 200}};
    clock = 1_000_000;
    tsn = 0;
    warnings = [];
    const listeners = [];
    const eventBus = {
        onDeviceMessage: (key, cb) => listeners.push(cb),
        removeListeners: () => listeners.splice(0),
        emitMQTTMessage: ({topic, message}) => {
            const payload = JSON.parse(message);
            sent.push({topic, payload});
            const name = topic.split("/")[1];
            if (payload.state) states[name] = {...states[name], state: payload.state};
        },
        emit: (data) => listeners.forEach((cb) => cb(data)),
    };
    const zigbee = {resolveEntity: (name) => (name in states || name === SWITCH ? {name} : undefined)};
    const state = {get: (entity) => states[entity.name]};
    const settings = {get: () => ({mqtt: {base_topic: "zigbee2mqtt"}})};
    const logger = {info: () => {}, warning: (m) => warnings.push(m), error: (m) => assert.fail(m)};
    ext = new HueWallSwitch(zigbee, undefined, state, undefined, eventBus, undefined, undefined, undefined, settings, logger);
    ext.now = () => clock;
    ext.switches = {[SWITCH]: {1: TARGET}}; // tests do not depend on the example configuration
    ext.bus = eventBus;
    await ext.start();
});

function note(type, {device = SWITCH, button = 1, sameFrame = false} = {}) {
    if (!sameFrame) tsn += 1;
    ext.bus.emit({
        type: "commandHueNotification",
        device: {name: device},
        data: {button, type, time: 0},
        meta: {zclTransactionSequenceNumber: tsn},
        groupID: 0,
    });
}

function at(ms) {
    clock += ms;
}

// One physical short press as the module reports it: press, release, then the extra pair.
function shortPress() {
    note(PRESS);
    at(150);
    note(SHORT_RELEASE);
    at(40);
    note(PRESS);
    at(10);
    note(SHORT_RELEASE);
    at(2000);
}

function holdFor(holds) {
    note(PRESS);
    at(1000);
    for (let i = 0; i < holds; i++) {
        note(HOLD);
        at(700);
    }
    note(LONG_RELEASE);
    at(10);
    note(PRESS);
    at(10);
    note(SHORT_RELEASE);
    at(2000);
}

const payloads = () => sent.map((s) => s.payload);

test("press while off turns on at once, the extra pair is ignored", () => {
    note(PRESS);
    assert.deepEqual(payloads(), [{state: "ON"}]);
    at(150);
    note(SHORT_RELEASE);
    at(40);
    note(PRESS);
    at(10);
    note(SHORT_RELEASE);
    assert.deepEqual(payloads(), [{state: "ON"}]);
    assert.equal(sent[0].topic, `zigbee2mqtt/${TARGET}/set`);
});

test("press while on turns off on release", () => {
    states[TARGET].state = "ON";
    note(PRESS);
    assert.deepEqual(payloads(), []);
    at(150);
    note(SHORT_RELEASE);
    assert.deepEqual(payloads(), [{state: "OFF"}]);
});

test("each press follows the real state, also after it was switched elsewhere", () => {
    shortPress();
    shortPress();
    states[TARGET].state = "ON"; // switched on by Home Assistant
    shortPress();
    states[TARGET].state = "ON"; // and again, the light was already off
    shortPress();
    assert.deepEqual(payloads(), [{state: "ON"}, {state: "OFF"}, {state: "OFF"}, {state: "OFF"}]);
});

test("hold while on dims down from a bright level and stops on release", () => {
    states[TARGET] = {state: "ON", brightness: 200};
    holdFor(3);
    assert.deepEqual(payloads(), [{brightness_move: -70}, {brightness_move: 0}]);
    assert.equal(states[TARGET].state, "ON");
});

test("hold while on dims up from a dark level", () => {
    states[TARGET] = {state: "ON", brightness: 40};
    holdFor(2);
    assert.deepEqual(payloads(), [{brightness_move: 70}, {brightness_move: 0}]);
});

test("a second hold soon after dims the other way, a later one starts over", () => {
    states[TARGET] = {state: "ON", brightness: 200};
    holdFor(2);
    holdFor(2);
    at(10_000);
    holdFor(2);
    assert.deepEqual(payloads(), [
        {brightness_move: -70},
        {brightness_move: 0},
        {brightness_move: 70},
        {brightness_move: 0},
        {brightness_move: -70},
        {brightness_move: 0},
    ]);
});

test("hold while off turns on and brightens", () => {
    holdFor(2);
    assert.deepEqual(payloads(), [{state: "ON"}, {brightness_move: 70}, {brightness_move: 0}]);
});

test("the same frame arriving twice is handled once", () => {
    note(PRESS);
    note(PRESS, {sameFrame: true});
    at(150);
    note(SHORT_RELEASE);
    note(SHORT_RELEASE, {sameFrame: true});
    assert.deepEqual(payloads(), [{state: "ON"}]);
});

test("a quick real second press is handled, its echo is not", () => {
    note(PRESS);
    at(110);
    note(SHORT_RELEASE);
    at(130); // echo of the first press
    note(PRESS);
    at(10);
    note(SHORT_RELEASE);
    at(330); // second physical press
    note(PRESS);
    at(90);
    note(SHORT_RELEASE);
    at(80); // its echo
    note(PRESS);
    at(10);
    note(SHORT_RELEASE);
    assert.deepEqual(payloads(), [{state: "ON"}, {state: "OFF"}]);
});

test("presses without an echo are all handled", () => {
    for (let i = 0; i < 4; i++) {
        note(PRESS);
        at(100);
        note(SHORT_RELEASE);
        at(1500);
    }
    assert.deepEqual(payloads(), [{state: "ON"}, {state: "OFF"}, {state: "ON"}, {state: "OFF"}]);
});

test("other devices, buttons and message types are ignored", () => {
    note(PRESS, {device: "some-other-switch"});
    note(PRESS, {button: 2});
    ext.bus.emit({type: "commandOn", device: {name: SWITCH}, data: {}, meta: {}, groupID: 0});
    ext.bus.emit({type: "attributeReport", device: {name: SWITCH}, data: {batteryPercentageRemaining: 200}, meta: {}});
    assert.deepEqual(payloads(), []);
});

test("an unknown target is passed on without throwing", () => {
    ext.switches = {[SWITCH]: {1: "no-such-group"}};
    note(PRESS);
    assert.deepEqual(payloads(), [{state: "ON"}]);
    assert.equal(sent[0].topic, "zigbee2mqtt/no-such-group/set");
});

test("stop removes the listener", async () => {
    await ext.stop();
    note(PRESS);
    assert.deepEqual(payloads(), []);
});

test("a rocker switches on every flip, however fast", () => {
    ext.switches = {[SWITCH]: {1: {target: TARGET, rocker: true}}};
    for (let i = 0; i < 5; i++) {
        note(PRESS);
        at(100);
        note(SHORT_RELEASE);
        at(80);
    }
    assert.deepEqual(payloads(), [{state: "ON"}, {state: "OFF"}, {state: "ON"}, {state: "OFF"}, {state: "ON"}]);
});

test("an object entry without rocker keeps the echo window", () => {
    ext.switches = {[SWITCH]: {1: {target: TARGET}}};
    note(PRESS);
    at(100);
    note(SHORT_RELEASE);
    at(50);
    note(PRESS);
    at(10);
    note(SHORT_RELEASE);
    assert.deepEqual(payloads(), [{state: "ON"}]);
});

test("entries are parsed into target and echo window", () => {
    assert.deepEqual(parseEntry("lights"), {target: "lights", echoMs: 250});
    assert.deepEqual(parseEntry({target: "lights"}), {target: "lights", echoMs: 250});
    assert.deepEqual(parseEntry({target: "lights", rocker: true}), {target: "lights", echoMs: 0});
    assert.deepEqual(parseEntry({target: "lights", echoMs: 400}), {target: "lights", echoMs: 400});
    assert.equal(parseEntry(""), undefined);
    assert.equal(parseEntry({rocker: true}), undefined);
    assert.equal(parseEntry(undefined), undefined);
});

test("start warns about unknown switches, targets and entries without a target", async () => {
    assert.deepEqual(warnings, []);
    await ext.stop();
    ext.switches = {[SWITCH]: {1: "no-such-group", 2: {rocker: true}}, "no-such-switch": {1: TARGET}};
    await ext.start();
    assert.deepEqual(warnings, [
        "hue-wall-switch: unknown target 'no-such-group' for 'hallway-wall-switch' button 1",
        "hue-wall-switch: 'hallway-wall-switch' button 2 has no target",
        "hue-wall-switch: unknown switch 'no-such-switch'",
    ]);
});

test("every button in the example configuration names a target", () => {
    for (const [name, buttons] of Object.entries(SWITCHES)) {
        for (const [button, entry] of Object.entries(buttons)) {
            assert.ok(parseEntry(entry), `${name}/${button}`);
            assert.ok(/^[1-4]$/.test(button), `${name}/${button}`);
        }
    }
});

/**
 * Zigbee2MQTT external extension: switch and dim lights from Hue wall switch modules without direct bindings.
 * https://github.com/Angyld-tur/zigbee2mqtt-hue-wall-switch
 *
 * Hue wall switch modules (RDM001, RDM004) with newer firmware (seen with 2.85.x) do not work well when
 * they are bound directly to lights. They send On or Off from their own memory instead of toggling: once
 * the lights were switched any other way (Home Assistant, app, another switch), the next press repeats
 * the current state and does nothing. They send no level commands when held, so dimming through the
 * binding does not work either.
 *
 * This extension replaces the binding. It reacts to the module's Hue button notifications and switches
 * and dims the target through Zigbee2MQTT's own set handling, based on the target's real state. It runs
 * inside Zigbee2MQTT, so the switches keep working while Home Assistant is down.
 *
 * Per configured button:
 * - press while the target is off: turn it on at once
 * - short release while the target is on: turn it off
 * - hold: dim; brighten right after turning on, otherwise start towards the far end of the range and
 *   alternate when held again within a few seconds; stop on release
 * - rocker: every flip switches
 *
 * Before using it, set the module's device_mode to match the wiring (single_push_button for push
 * buttons, single_rocker for rocker switches) and remove the module's direct bindings to the lights.
 * See the README.
 */

// Edit before installing: module friendly name -> button -> what the button controls.
// The button is 1 (single modes) or 1 and 2 (dual modes). The value is the friendly name of a light or
// group, or {target: "...", rocker: true} for a real rocker switch.
export const SWITCHES = {
    "hallway-wall-switch": {1: "hallway-lights"},
    "bathroom-wall-switch": {1: {target: "bathroom-ceiling-light", rocker: true}},
};

const DIM_RATE = 70; // brightness steps per second on the 0-254 scale
// A push button on a module in rocker mode reports an extra press/release pair right after the release
// (seen 6-130 ms later). Presses within this window after a release are ignored. Not used for rockers,
// where each flip is a single press/release pair. {echoMs} in an entry overrides it.
const ECHO_MS = 250;
const ALTERNATE_MS = 5000; // a new hold within this time after the last one dims the other way
const SAME_FRAME_MS = 1000; // one frame can arrive twice (unicast and group binding)

const PRESS = 0;
const HOLD = 1;
const SHORT_RELEASE = 2;
const LONG_RELEASE = 3;

export function parseEntry(entry) {
    if (typeof entry === "string" && entry) return {target: entry, echoMs: ECHO_MS};
    if (!entry || typeof entry.target !== "string" || !entry.target) return undefined;
    return {target: entry.target, echoMs: entry.echoMs ?? (entry.rocker ? 0 : ECHO_MS)};
}

export default class HueWallSwitch {
    constructor(zigbee, mqtt, state, publishEntityState, eventBus, enableDisableExtension, restartCallback, addExtension, settings, logger) {
        this.zigbee = zigbee;
        this.state = state;
        this.eventBus = eventBus;
        this.settings = settings;
        this.logger = logger;
        this.switches = SWITCHES;
        this.buttons = new Map();
        this.now = () => Date.now();
    }

    async start() {
        this.eventBus.onDeviceMessage(this, (data) => this.onDeviceMessage(data));
        for (const [name, buttons] of Object.entries(this.switches)) {
            if (!this.zigbee.resolveEntity(name)) this.logger.warning(`hue-wall-switch: unknown switch '${name}'`);
            for (const [button, entry] of Object.entries(buttons)) {
                const parsed = parseEntry(entry);
                if (!parsed) {
                    this.logger.warning(`hue-wall-switch: '${name}' button ${button} has no target`);
                } else if (!this.zigbee.resolveEntity(parsed.target)) {
                    this.logger.warning(`hue-wall-switch: unknown target '${parsed.target}' for '${name}' button ${button}`);
                }
            }
        }
        this.logger.info(`hue-wall-switch: handling ${Object.keys(this.switches).join(", ")}`);
    }

    async stop() {
        this.eventBus.removeListeners(this);
    }

    onDeviceMessage(data) {
        try {
            if (data.type !== "commandHueNotification") return;
            const name = data.device?.name;
            const button = data.data?.button;
            const entry = parseEntry(this.switches[name]?.[button]);
            if (!entry) return;
            const now = this.now();
            const b = this.button(`${name}/${button}`);
            const tsn = data.meta?.zclTransactionSequenceNumber;
            if (tsn !== undefined && tsn === b.lastTsn && now - b.lastTsnAt < SAME_FRAME_MS) return;
            b.lastTsn = tsn;
            b.lastTsnAt = now;
            this.handle(b, data.data.type, entry.target, now, entry.echoMs);
        } catch (error) {
            this.logger.error(`hue-wall-switch: ${error?.stack ?? error}`);
        }
    }

    button(key) {
        if (!this.buttons.has(key)) {
            this.buttons.set(key, {
                pressed: false,
                turnedOn: false,
                dimming: false,
                lastDir: 0,
                lastDimEnd: 0,
                quietUntil: 0,
                lastTsn: undefined,
                lastTsnAt: 0,
            });
        }
        return this.buttons.get(key);
    }

    handle(b, type, target, now, echoMs = ECHO_MS) {
        if (type === PRESS) {
            if (now < b.quietUntil) return;
            b.pressed = true;
            b.dimming = false;
            b.turnedOn = !this.isOn(target);
            if (b.turnedOn) this.set(target, {state: "ON"});
        } else if (type === HOLD) {
            if (!b.pressed || b.dimming) return;
            b.dimming = true;
            b.lastDir = this.dimDirection(b, target, now);
            this.set(target, {brightness_move: b.lastDir * DIM_RATE});
        } else if (type === SHORT_RELEASE) {
            if (now < b.quietUntil || !b.pressed) return;
            b.pressed = false;
            b.quietUntil = now + echoMs;
            if (!b.turnedOn && this.isOn(target)) this.set(target, {state: "OFF"});
        } else if (type === LONG_RELEASE) {
            if (b.dimming) {
                this.set(target, {brightness_move: 0});
                b.lastDimEnd = now;
            }
            b.pressed = false;
            b.dimming = false;
            b.quietUntil = now + echoMs;
        }
    }

    dimDirection(b, target, now) {
        if (b.turnedOn) return 1;
        if (b.lastDir && now - b.lastDimEnd < ALTERNATE_MS) return -b.lastDir;
        const brightness = this.targetState(target).brightness;
        return typeof brightness === "number" && brightness < 128 ? 1 : -1;
    }

    targetState(target) {
        const entity = this.zigbee.resolveEntity(target);
        return entity ? this.state.get(entity) ?? {} : {};
    }

    isOn(target) {
        return this.targetState(target).state === "ON";
    }

    set(target, payload) {
        const base = this.settings.get().mqtt.base_topic;
        this.logger.info(`hue-wall-switch: ${target} <- ${JSON.stringify(payload)}`);
        this.eventBus.emitMQTTMessage({topic: `${base}/${target}/set`, message: JSON.stringify(payload)});
    }
}

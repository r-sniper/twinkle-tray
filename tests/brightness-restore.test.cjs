const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const path = require('node:path')
const { parse } = require('@babel/parser')
const { traverseFast } = require('@babel/types')

// Run the main process's power hook, idle timers and restore code without Electron.
const source = fs.readFileSync(path.join(__dirname, '../src/electron.js'), 'utf8')
const ast = parse(source, { allowReturnOutsideFunction: true })
const names = [
    'getKnownDisplays', 'updateKnownDisplays', 'setKnownBrightness', 'applyProfile',
    'handleMetricsChange', 'handleMonitorChange', 'idleCheckLong', 'startIdleCheckShort', 'idleCheckShort', 'getIdleSettingValue',
    'withoutWindowsBrightness', 'usesGammaSlider', 'canUseGammaRamp', 'usesExtendedMinimum',
    'updateBrightness', 'normalizeBrightness', 'applyLinkedFeatures'
]
const functions = ast.program.body.filter(n => n.type === 'FunctionDeclaration' && names.includes(n.id.name))
traverseFast(ast, node => {
    if (node.type === 'CallExpression' && node.callee.property?.name === 'hookWindowMessage'
        && node.arguments[0].value === 0x218) functions.push(node)
})
const script = new vm.Script(functions.map(n => source.slice(n.start, n.end)).join('\n'))

function displays(panel, external) {
    return {
        panel: { id: 'panel', key: 'panel', type: 'wmi', brightness: panel, brightnessRaw: panel },
        external: { id: 'external', key: 'external', type: 'ddcci', brightnessType: 16, brightness: external }
    }
}

function setup(t) {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
    let onPower
    const writes = []
    const saves = []
    const noop = () => {}
    const fail = (...args) => assert.fail(args.join(' '))
    const state = {
        mainWindow: { hookWindowMessage: (_, fn) => { onPower = fn } },
        PowerEvents: { getPowerSetting: value => value },
        settings: { useGuidPresenceEvent: true, useGuidBrightnessEvent: true, detectIdleTimeSeconds: 0, detectIdleTimeMinutes: 5 },
        tempSettings: { pauseIdleDetection: false },
        monitors: displays(90, 40), lastKnownDisplays: displays(90, 40),
        monitorsThread: { send: msg => writes.push([msg.id || 'panel', msg.brightness]) },
        knownDisplaysPath: 'memory', fs: { writeFileSync: (_, json) => saves.push(JSON.parse(json)) },
        refreshMonitors: async () => { state.monitors = displays(60, 10) },
        isWindowsUserIdle: false, isUserIdle: false, userIdleDimmed: false, monitorThreadStartDeferred: false,
        sessionDisplayState: 1, displayWasOff: false, ignoreBrightnessEvent: false, ignoreBrightnessEventTimeout: null,
        resumeRecoveryInProgress: false, hasRecentlyInteracted: false, isStartupGracePeriod: false,
        handleChangeTimeout1: null, handleChangeTimeout2: null, updateKnownDisplaysTimeout: null, skipFirstMonChange: true,
        currentTransition: null, notIdleMonitor: null, idleMonitorBlock: null, lastIdleTime: 200,
        powerMonitor: { getSystemIdleTime: () => 0 }, applyCurrentAdjustmentEvent: () => false,
        setTimeout, clearTimeout, setInterval, clearInterval,
        Utils: require('../src/Utils'), debug: { error: fail }, console: { log: noop, error: fail },
        blockBadDisplays: () => ({ release: noop }), shouldSkipDisplay: () => false,
        hasEnabledLinkedFeatures: () => false, clearRecentlyWokeUpLater: noop, handleBackgroundUpdate: noop,
        applyOrder: noop, applyRemaps: noop, sendToAllWindows: noop, setTrayPercent: noop,
        recordMonitorWrite: noop, reapplyGammaRamps: noop
    }
    script.runInNewContext(state)
    const event = (name, data) => onPower({ readUInt32LE: () => 32787 }, { readBigUInt64LE: () => ({ name, data }) })
    return {
        state, writes, saves,
        brightness: value => event('GUID_VIDEO_CURRENT_MONITOR_BRIGHTNESS', value),
        presence: value => event('GUID_SESSION_USER_PRESENCE', value),
        display: value => event('GUID_SESSION_DISPLAY_STATUS', value),
        advance: async ms => {
            t.mock.timers.tick(ms)
            await new Promise(setImmediate)
        }
    }
}

test('returning from Windows dimming keeps the panel level and restores DDC/CI', async t => {
    const { state, brightness, presence, display, advance, writes, saves } = setup(t)
    brightness(60)
    assert.equal(state.monitors.panel.brightness, 60)
    assert.equal(state.lastKnownDisplays.panel.brightness, 90)
    presence(2)
    brightness(30)
    display(2)
    brightness(60)
    presence(0)
    display(1)
    await advance(7000)
    assert.deepEqual(writes, [['external', 40]])
    assert.equal(state.monitors.panel.brightness, 60)
    await advance(3000)
    assert.equal(saves[0].panel.brightness, 60)
})

test('a pending save and the idle snapshot exclude temporary Windows dimming', async t => {
    const { state, brightness, presence, display, advance, saves } = setup(t)
    brightness(60)
    await state.updateKnownDisplays(true, true)
    state.updateBrightness('external', 55)
    presence(2)
    brightness(30)
    await advance(3000)
    display(2)
    presence(0)
    await state.startIdleCheckShort()
    assert.deepEqual(saves.map(s => [s.panel.brightness, s.external.brightness]), [[60, 40], [60, 55], [60, 55]])
})

test('presence alone never sends a backlight write, even if key notifications were missed', async t => {
    const { state, presence, advance, writes, saves } = setup(t)
    state.settings.useGuidBrightnessEvent = false
    delete state.lastKnownDisplays.external
    presence(2)
    presence(0)
    await advance(7000)
    assert.equal(state.monitors.panel.brightness, 60)
    assert.deepEqual(writes, [])
    await advance(3000)
    assert.deepEqual(saves, [])
    // Explicitly applying the saved profile must still work.
    state.setKnownBrightness()
    assert.deepEqual(writes, [['panel', 90]])
})

test('both idle polling restores leave Windows brightness alone without app dimming', async t => {
    const { state, brightness, writes, advance } = setup(t)
    await state.startIdleCheckShort()
    brightness(60)
    state.idleCheckShort()
    await advance(4000)
    assert.deepEqual(writes, [['external', 40], ['external', 40]])
})

test('with dimming disabled, polling takes one snapshot per idle period', async t => {
    const { state, brightness, advance, saves, writes } = setup(t)
    let seconds = 180
    state.powerMonitor.getSystemIdleTime = () => seconds
    brightness(60)
    state.idleCheckLong()
    await advance(0)
    seconds = 181
    await advance(1000)
    assert.deepEqual(writes, [])
    seconds = 185
    state.idleCheckLong()
    await advance(4000)
    assert.equal(saves.length, 1)
    seconds = 0
    await advance(1000)
    await advance(4000)
    brightness(70)
    seconds = 180
    state.idleCheckLong()
    assert.deepEqual(saves.map(s => s.panel.brightness), [60, 70])
})

test('a display that actually switched off still gets a full restore, once', async t => {
    const { presence, display, advance, writes } = setup(t)
    presence(2)
    display(0)
    display(1)
    presence(0)
    await advance(7000)
    assert.deepEqual(writes, [['panel', 90], ['external', 40]])
    presence(2)
    presence(0)
    await advance(7000)
    assert.deepEqual(writes.slice(2), [['external', 40]])
})

test('Twinkle Tray idle dimming still restores the panel', async t => {
    const { state, writes, advance } = setup(t)
    state.settings.detectIdleTimeEnabled = true
    await state.startIdleCheckShort()
    state.userIdleDimmed = true
    state.monitors = displays(0, 0)
    state.idleCheckShort()
    await advance(4000)
    assert.deepEqual(writes, [['panel', 90], ['external', 40], ['panel', 90], ['external', 40]])
})

test('reconnecting displays outside startup still reapplies saved brightness', async t => {
    const { state, writes, advance } = setup(t)
    state.handleMonitorChange('win32')
    await advance(5000)
    assert.deepEqual(writes, [['panel', 90], ['external', 40]])
})

test('presence restore keeps startup readings and respects disabled auto-apply', async t => {
    const { state, presence, advance, writes } = setup(t)
    state.isStartupGracePeriod = true
    presence(2)
    presence(0)
    await advance(7000)
    assert.deepEqual(writes, [['external', 10]])
    state.isStartupGracePeriod = false
    state.settings.disableAutoApply = true
    presence(2)
    presence(0)
    await advance(7000)
    assert.equal(writes.length, 1)
})

test('an internal panel with a gamma slider still gets its software brightness restored', async t => {
    const { state, presence, advance } = setup(t)
    state.settings.gammaAsMainSliderDisplays = { panel: true }
    state.sliderLevelToGammaLevel = value => value
    state.refreshMonitors = async () => { state.monitors.panel.gammaBrightness = 100 }
    const controls = []
    state.monitorsThread.send = msg => controls.push(msg.type)
    presence(2)
    presence(0)
    await advance(7000)
    assert.deepEqual(controls, ['gamma', 'brightness'])
})

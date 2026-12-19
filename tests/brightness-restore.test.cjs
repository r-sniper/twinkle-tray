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
    'getKnownDisplays', 'updateKnownDisplays', 'saveKnownDisplays', 'setKnownBrightness', 'applyProfile',
    'scheduleWindowsBrightnessSave', 'cancelWindowsBrightnessSave', 'waitingForDisplayRestore', 'finishDisplayWake',
    'handleMetricsChange', 'handleMonitorChange', 'idleCheckLong', 'startIdleCheckShort', 'idleCheckShort', 'getIdleSettingValue',
    'usesWindowsBrightness', 'withoutWindowsBrightness', 'usesGammaSlider', 'canUseGammaRamp', 'usesExtendedMinimum',
    'updateBrightness', 'normalizeBrightness', 'applyLinkedFeatures', 'setRecentlyInteracted'
]
const functions = ast.program.body.filter(n => n.type === 'FunctionDeclaration' && names.includes(n.id.name))
const saveState = ast.program.body.filter(n => n.type === 'VariableDeclaration'
    && ['windowsBrightnessTimeout', 'KNOWN_DISPLAYS_SAVE_DELAY'].includes(n.declarations[0].id.name))
traverseFast(ast, node => {
    if (node.type === 'CallExpression' && node.callee.property?.name === 'hookWindowMessage'
        && node.arguments[0].value === 0x218) functions.push(node)
})
const script = new vm.Script([...saveState, ...functions].map(n => source.slice(n.start, n.end)).join('\n'))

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
        pendingMetricsRestore: null, handleChangeTimeout2: null, updateKnownDisplaysTimeout: null, skipFirstMonChange: true,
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
    const presence = value => event('GUID_SESSION_USER_PRESENCE', value)
    const display = value => event('GUID_SESSION_DISPLAY_STATUS', value)
    return {
        state, writes, saves, presence, display,
        brightness: value => event('GUID_VIDEO_CURRENT_MONITOR_BRIGHTNESS', value),
        powerCycle() {
            presence(2)
            display(0)
            display(1)
            presence(0)
        },
        advance: async ms => {
            t.mock.timers.tick(ms)
            await new Promise(setImmediate)
        }
    }
}

test('Windows key repeats update live immediately and save only the final level after three quiet seconds', async t => {
    const { state, brightness, advance, saves, writes } = setup(t)
    state.monitors.external.brightness = 10
    brightness(80)
    await advance(2000)
    brightness(70)
    await advance(2000)
    brightness(60)
    assert.equal(state.monitors.panel.brightness, 60)
    await advance(2999)
    assert.equal(state.lastKnownDisplays.panel.brightness, 90)
    assert.equal(saves.length, 0)
    await advance(1)
    assert.equal(saves.length, 1)
    assert.equal(saves[0].panel.brightness, 60)
    assert.equal(saves[0].panel.brightnessRaw, 60)
    assert.equal(saves[0].external.brightness, 40)
    assert.equal(state.lastKnownDisplays.panel.brightness, 60)
    assert.deepEqual(writes, [])
})

for (const [reason, change] of [
    ['inactivity', ({ presence }) => { presence(2); presence(0) }],
    ['dimming', ({ display }) => { display(2); display(1) }],
    ['display power-off', ({ display }) => { display(0); display(1) }]
]) {
    test(reason + ' cancels a Windows save even if the session returns before the deadline', async t => {
        const ctx = setup(t)
        ctx.brightness(30)
        await ctx.advance(13)
        change(ctx)
        await ctx.advance(3000)
        assert.equal(ctx.saves.length, 0)
        assert.equal(ctx.state.lastKnownDisplays.panel.brightness, 90)
    })
}

test('a dim notification cannot cancel a pending external save or leak into it', async t => {
    const { state, brightness, display, advance, saves } = setup(t)
    state.updateBrightness('external', 55)
    await advance(2995)
    brightness(30)
    await advance(5)
    display(2)
    await advance(3000)
    assert.deepEqual(saves.map(s => [s.panel.brightness, s.external.brightness]), [[90, 55]])
})

test('a laptop key and an external edit keep independent save deadlines', async t => {
    const { state, brightness, advance, saves } = setup(t)
    brightness(60)
    await advance(1000)
    state.updateBrightness('external', 55)
    await advance(2000)
    assert.deepEqual(saves.map(s => [s.panel.brightness, s.external.brightness]), [[60, 40]])
    await advance(1000)
    assert.deepEqual(saves.map(s => [s.panel.brightness, s.external.brightness]), [[60, 40], [60, 55]])
})

test('a reconnect uses the level saved by Windows keys before any idle snapshot', async t => {
    const { state, brightness, advance, writes } = setup(t)
    brightness(70)
    await advance(3000)
    state.handleMonitorChange('win32')
    await advance(5000)
    assert.deepEqual(writes, [['panel', 70], ['external', 40]])
})

test('inactivity before the idle snapshot retains the last settled panel level for a real wake', async t => {
    const { state, brightness, presence, display, advance, saves, writes } = setup(t)
    brightness(60)
    await advance(3000)
    presence(2)
    await state.startIdleCheckShort()
    assert.deepEqual(saves.map(s => s.panel.brightness), [60, 60])

    brightness(30)
    display(2)
    display(0)
    display(1)
    presence(0)
    await advance(7000)
    const panelLevels = writes.filter(([id]) => id === 'panel').map(([, level]) => level)
    assert.deepEqual([...new Set(panelLevels)], [60])
})

test('Windows backlight events leave gamma and SDR sliders alone', async t => {
    const { state, brightness, advance, saves } = setup(t)
    state.settings.gammaAsMainSliderDisplays = { panel: true }
    state.monitors.panel.gammaBrightness = 80
    brightness(60)
    await advance(3000)
    state.monitors.panel.hdr = 'active'
    state.settings.sdrAsMainSliderDisplays = { panel: true }
    brightness(50)
    await advance(3000)
    assert.equal(state.monitors.panel.brightness, 90)
    assert.deepEqual(saves, [])
})

test('events received while inactive or dimmed do not start a save', async t => {
    const { brightness, presence, display, advance, saves } = setup(t)
    presence(2)
    brightness(30)
    presence(0)
    await advance(3000)
    display(2)
    brightness(25)
    display(1)
    await advance(3000)
    assert.deepEqual(saves, [])
})

test('a newer app slider change supersedes the pending Windows level and ignores the echo', async t => {
    const { state, brightness, advance, saves } = setup(t)
    brightness(60)
    await advance(1000)
    state.updateBrightness('panel', 75)
    await advance(100)
    brightness(60)
    await advance(2899)
    assert.equal(saves.length, 0)
    await advance(1)
    assert.deepEqual(saves.map(s => s.panel.brightness), [75])
})

test('an old Windows timer cannot save a different panel or a changed reading', async t => {
    const { state, brightness, advance, saves } = setup(t)
    brightness(60)
    state.monitors.panel = displays(40, 10).panel
    await advance(3000)
    brightness(65)
    state.monitors.panel.id = 'replacement'
    await advance(3000)
    assert.deepEqual(saves, [])
})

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
    const { state, brightness, presence, advance, writes, saves } = setup(t)
    state.settings.useGuidBrightnessEvent = false
    delete state.lastKnownDisplays.external
    brightness(60)
    await advance(3000)
    assert.equal(state.monitors.panel.brightness, 90)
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

test('polling restores the panel on both passes only for the idle period with a power cycle', async t => {
    const { state, powerCycle, brightness, writes, advance } = setup(t)
    state.settings.useGuidPresenceEvent = false
    await state.startIdleCheckShort()
    powerCycle()
    brightness(100)
    state.idleCheckShort()
    await advance(600)
    brightness(100)
    await advance(3400)
    assert.deepEqual(writes, [['panel', 90], ['external', 40], ['panel', 90], ['external', 40]])

    await state.startIdleCheckShort()
    brightness(60)
    state.idleCheckShort()
    await advance(4000)
    assert.deepEqual(writes.slice(4), [['external', 40], ['external', 40]])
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
    const { presence, powerCycle, advance, writes } = setup(t)
    powerCycle()
    await advance(7000)
    assert.deepEqual(writes, [['panel', 90], ['external', 40]])
    presence(2)
    presence(0)
    await advance(7000)
    assert.deepEqual(writes.slice(2), [['external', 40]])
})

test('screen-off during the presence delay upgrades the pending restore', async t => {
    const { presence, display, brightness, advance, writes } = setup(t)
    presence(2)
    presence(0)
    await advance(1000)
    display(0)
    display(1)
    brightness(100)
    await advance(6000)
    assert.deepEqual(writes, [['panel', 90], ['external', 40]])
})

test('screen-off between idle polls restores the panel on the second pass', async t => {
    const { state, display, brightness, advance, writes } = setup(t)
    state.settings.useGuidPresenceEvent = false
    await state.startIdleCheckShort()
    state.idleCheckShort()
    display(0)
    display(1)
    brightness(100)
    await advance(4000)
    assert.deepEqual(writes, [['external', 40], ['panel', 90], ['external', 40]])
})

test('a wake reading cannot replace the saved panel level before the delayed restore', async t => {
    const { state, powerCycle, brightness, advance, writes, saves } = setup(t)
    powerCycle()
    brightness(100)
    assert.equal(state.monitors.panel.brightness, 100)
    await advance(3000)
    assert.equal(state.lastKnownDisplays.panel.brightness, 90)
    assert.deepEqual(saves, [])
    await advance(4000)
    assert.deepEqual(writes, [['panel', 90], ['external', 40]])

    await advance(500)
    brightness(65)
    await advance(3000)
    assert.equal(saves.at(-1).panel.brightness, 65)
})

test('a full metrics restore protects the saved panel level without a power cycle', async t => {
    const { state, brightness, writes, saves, advance } = setup(t)
    state.handleMetricsChange('wm_displaychange')
    brightness(100)
    await advance(3000)
    assert.deepEqual(saves, [])
    await advance(4000)
    assert.deepEqual(writes, [['panel', 90], ['external', 40]])
})

for (const event of ['wm_displaychange', 'display-metrics-changed']) {
    test(`resuming input keeps the pending panel restore from ${event}`, async t => {
        const { state, presence, brightness, advance, saves, writes } = setup(t)
        presence(2)
        state.handleMetricsChange(event)
        await advance(1000)
        presence(0)
        brightness(100)
        await advance(3000)
        assert.equal(state.lastKnownDisplays.panel.brightness, 90)
        assert.deepEqual(saves, [])
        await advance(3000)
        assert.deepEqual(writes, [])
        await advance(1000)
        assert.deepEqual(writes, [['panel', 90], ['external', 40]])
    })
}

test('resume protects the saved level only when automatic refresh is enabled', async t => {
    const { state, brightness, saves, advance } = setup(t)
    state.resumeRecoveryInProgress = true
    brightness(100)
    await advance(3000)
    assert.deepEqual(saves, [])
    state.settings.disableAutoRefresh = true
    brightness(65)
    await advance(3000)
    assert.equal(saves[0].panel.brightness, 65)
})

test('an input-only restore still allows Windows keys to save immediately after a wake', async t => {
    const { powerCycle, presence, brightness, saves, advance, writes } = setup(t)
    powerCycle()
    await advance(7000)
    await advance(500)
    presence(2)
    presence(0)
    brightness(65)
    await advance(3000)
    assert.equal(saves.at(-1).panel.brightness, 65)
    await advance(4000)
    assert.deepEqual(writes.slice(2), [['external', 40]])
})

test('a hardware refresh taking over a wake releases the panel for later saves', async t => {
    const { state, powerCycle, brightness, advance, writes, saves } = setup(t)
    state.handleMonitorChange('win32')
    powerCycle()
    await advance(4000)
    state.handleMonitorChange('win32')
    brightness(100)
    await advance(3000)
    assert.deepEqual(writes, [])
    assert.deepEqual(saves, [])
    await advance(2000)
    assert.deepEqual(writes, [['panel', 90], ['external', 40]])
    await advance(500)
    brightness(70)
    await advance(3000)
    assert.equal(saves.at(-1).panel.brightness, 70)
})

test('screen-off during the slider save delay keeps the explicit panel edit', async t => {
    const { state, presence, display, brightness, advance, writes, saves } = setup(t)
    state.setRecentlyInteracted(true)
    state.updateBrightness('panel', 75)
    await advance(1000)
    presence(2)
    display(0)
    await advance(1999)
    assert.deepEqual(saves, [])
    await advance(1)
    assert.equal(saves[0].panel.brightness, 75)
    display(1)
    presence(0)
    brightness(100)
    await advance(7000)
    assert.deepEqual(writes, [['panel', 75], ['panel', 75], ['external', 40]])
})

test('a Twinkle Tray slider edit during wake becomes the restore target even after interaction expires', async t => {
    const { state, powerCycle, brightness, advance, writes, saves } = setup(t)
    powerCycle()
    await advance(1000)
    state.setRecentlyInteracted(true)
    state.updateBrightness('panel', 75)
    await advance(600)
    brightness(100)
    await advance(2399)
    assert.deepEqual(saves, [])
    await advance(1)
    assert.equal(saves[0].panel.brightness, 75)
    await advance(3000)
    assert.equal(state.hasRecentlyInteracted, false)
    assert.deepEqual(writes, [['panel', 75], ['panel', 75], ['external', 40]])
})

test('saving an external edit during wake preserves the panel restore target', async t => {
    const { state, powerCycle, brightness, advance, writes, saves } = setup(t)
    powerCycle()
    brightness(100)
    state.updateBrightness('external', 50)
    await advance(3000)
    assert.deepEqual(saves.map(s => [s.panel.brightness, s.external.brightness]), [[90, 50]])
    await advance(4000)
    assert.deepEqual(writes.slice(1), [['panel', 90], ['external', 50]])
})

test('a wake with auto-apply disabled still saves Windows changes', async t => {
    const { state, powerCycle, brightness, advance, writes, saves } = setup(t)
    state.settings.disableAutoApply = true
    powerCycle()
    brightness(65)
    await advance(3000)
    assert.equal(saves[0].panel.brightness, 65)
    await advance(4000)
    assert.deepEqual(writes, [])
})

test('Twinkle Tray idle dimming still restores the panel', async t => {
    const { state, writes, advance } = setup(t)
    state.settings.detectIdleTimeEnabled = true
    await state.startIdleCheckShort()
    state.userIdleDimmed = true
    state.updateBrightness('panel', 0)
    assert.equal(state.lastKnownDisplays.panel.brightness, 90)
    state.idleCheckShort()
    await advance(4000)
    assert.deepEqual(writes, [['panel', 0], ['panel', 90], ['external', 40], ['panel', 90], ['external', 40]])
})

test('reconnecting displays outside startup still reapplies saved brightness', async t => {
    const { state, brightness, writes, saves, advance } = setup(t)
    state.handleMonitorChange('win32')
    brightness(100)
    await advance(3000)
    assert.deepEqual(saves, [])
    await advance(2000)
    assert.deepEqual(writes, [['panel', 90], ['external', 40]])
})

test('a reconnect keeps explicit panel edits and external saves while ignoring reset readings', async t => {
    const { state, brightness, writes, saves, advance } = setup(t)
    state.handleMonitorChange('win32')
    state.updateBrightness('panel', 75)
    state.updateBrightness('external', 50)
    await advance(600)
    brightness(100)
    await advance(3000)
    assert.deepEqual(saves.map(s => [s.panel.brightness, s.external.brightness]), [[75, 50]])
    await advance(1400)
    assert.deepEqual(writes.slice(2), [['panel', 75], ['external', 50]])
})

test('reconnects allow Windows saves during startup and with auto-apply off', async t => {
    const { state, brightness, writes, saves, advance } = setup(t)
    state.isStartupGracePeriod = true
    state.handleMonitorChange('win32')
    brightness(60)
    await advance(3000)
    assert.equal(saves[0].panel.brightness, 60)
    await advance(2000)
    assert.deepEqual(writes, [['panel', 60], ['external', 10]])
    state.isStartupGracePeriod = false
    state.settings.disableAutoApply = true
    state.handleMonitorChange('win32')
    await advance(600)
    brightness(65)
    await advance(4400)
    assert.equal(saves.at(-1).panel.brightness, 65)
    assert.equal(writes.length, 2)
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

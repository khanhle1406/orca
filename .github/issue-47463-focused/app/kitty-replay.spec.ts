// Copy to tests/e2e/terminal/ and run: ORCA_BACKGROUND_LAUNCH=1 KITTY_REPLAY_SCRIPT=<abs path to app/replay.cjs> pnpm run test:e2e kitty-replay --workers=1
// Replays Codex-like inline image scrolling in a real Orca terminal pane and prints KITTY_RESULT.
import { test } from '../desktop/electron-fixtures/orca-app'
import { expect } from '@stablyai/playwright-test'
import { ensureTerminalVisible } from '../desktop/renderer-probes/store'
import { focusActiveTerminalInput, waitForActivePanePtyId } from './input/terminal'
import { waitForActiveTerminalManager } from './layout/terminal-pane-operations'
import { resolveActiveTabId } from './layout/terminal-pane-identity'
import { nodeTerminalCommand } from './input/terminal-node-command'

test('kitty inline image replay in a real terminal pane', async ({ orcaPage }, testInfo) => {
  test.setTimeout(240_000)
  await ensureTerminalVisible(orcaPage, 30_000)
  await waitForActiveTerminalManager(orcaPage, 30_000)
  await waitForActivePanePtyId(orcaPage, 30_000)
  const tabId = await resolveActiveTabId(orcaPage)
  expect(tabId).toBeTruthy()
  await orcaPage.evaluate((id) => {
    const pane = (window as any).__paneManagers.get(id).getActivePane()
    const term = pane.terminal
    const probe: any = { renders: [], holdAt: 0, size: [term.cols, term.rows] }
    term.onRender(() => {
      const b = term.buffer.active
      const last = b.getLine(b.viewportY + term.rows - 1)?.translateToString(true) ?? ''
      const first = b.getLine(b.viewportY)?.translateToString(true) ?? ''
      const m = /#(\d{3})\s*$/.exec(last)
      probe.renders.push([performance.now(), m ? Number(m[1]) : 0])
      if (!probe.holdAt && first.includes('KITTY-REPLAY-HOLD')) {
        probe.holdAt = Date.now()
        probe.holdLine = first.trim()
      }
    })
    ;(window as any).__kittyProbe = probe
  }, tabId)
  await focusActiveTerminalInput(orcaPage)
  await orcaPage.keyboard.type(nodeTerminalCommand([process.env.KITTY_REPLAY_SCRIPT!]))
  await orcaPage.keyboard.press('Enter')
  await expect
    .poll(() => orcaPage.evaluate(() => (window as any).__kittyProbe.holdAt), { timeout: 180_000, intervals: [250] })
    .toBeGreaterThan(0)
  await orcaPage.waitForTimeout(1_000)
  await orcaPage.screenshot({ path: testInfo.outputPath('hold.png') })
  const result = await orcaPage.evaluate(() => {
    const probe = (window as any).__kittyProbe
    const renders: Array<[number, number]> = probe.renders
    const labelled = renders.filter(([, n]) => n > 0)
    const start = labelled[0]?.[0] ?? 0
    const lastFrame = renders.findLast(([, n]) => n > 0)?.[0] ?? start
    let longestNoRender = 0
    let longestAfterFirstSecond = 0
    let gapAround: number[] = []
    const inRange = renders.filter(([t]) => t >= start && t <= lastFrame)
    for (let i = 1; i < inRange.length; i++) {
      const gap = inRange[i][0] - inRange[i - 1][0]
      if (gap > longestNoRender) {
        longestNoRender = gap
        gapAround = [inRange[i - 1][1], inRange[i][1]]
      }
      if (inRange[i - 1][0] - start > 1000) longestAfterFirstSecond = Math.max(longestAfterFirstSecond, gap)
    }
    const sentAt = Number(/sentAt=(\d+)/.exec(probe.holdLine)?.[1] ?? 0)
    const writeMs = Number(/writeMs=(\d+)/.exec(probe.holdLine)?.[1] ?? 0)
    return {
      size: probe.size,
      drawn: new Set(labelled.map(([, n]) => n)).size,
      longestNoRenderMs: Math.round(longestNoRender),
      gapAround,
      longestAfterFirstSecondMs: Math.round(longestAfterFirstSecond),
      firstLabelledRenderAfterMs: Math.round(start - (renders[0]?.[0] ?? start)),
      firstToLastFrameMs: Math.round(lastFrame - start),
      writeMs,
      holdShownAfterWriteMs: probe.holdAt - sentAt
    }
  })
  console.log(`KITTY_RESULT ${JSON.stringify(result)}`)
  await focusActiveTerminalInput(orcaPage)
  await orcaPage.keyboard.press('q')
})

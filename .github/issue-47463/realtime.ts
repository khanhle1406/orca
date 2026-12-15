export async function driveRealtime(
  stepCount: number,
  step: (n: number, offset: number) => Promise<number>,
  drain: () => Promise<void>
): Promise<{
  startMs: number
  ticks: number[]
  steps: { n: number; offset: number; due: number; sent: number; calls: number }[]
  drained: number
}> {
  const cycle = 2 * stepCount
  const marker = document.createElement('canvas')
  marker.width = 120
  marker.height = 10
  marker.style.cssText = 'position:fixed;left:0;top:0;width:96px;height:8px'
  document.body.append(marker)
  const pen = marker.getContext('2d')
  if (!pen) {
    throw new Error('Missing frame marker canvas')
  }
  const start = performance.now() + 1000
  const now = (): number => performance.now() - start
  const ticks: number[] = []
  let running = true
  const mark = (): void => {
    ticks.push(now())
    // The independent animation counter reveals if the recorder missed a renderer frame.
    pen.fillStyle = 'black'
    pen.fillRect(0, 0, 120, 10)
    pen.fillStyle = 'white'
    for (let bit = 0; bit < 12; bit++) {
      if (ticks.length & (1 << bit)) {
        pen.fillRect(bit * 10, 0, 10, 10)
      }
    }
    if (running) {
      requestAnimationFrame(mark)
    }
  }
  requestAnimationFrame(mark)
  const waitUntil = async (due: number): Promise<void> => {
    while (now() < due) {
      await new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, due - now())))
    }
  }
  const steps: { n: number; offset: number; due: number; sent: number; calls: number }[] = []
  for (let n = 1; n <= 360; n++) {
    const due = n <= cycle ? ((n - 1) * 1000) / 30 : 4000 + ((n - cycle - 1) * 1000) / 60
    await waitUntil(due)
    const sent = now()
    const offset = stepCount - Math.abs((n % cycle) - stepCount)
    const calls = await step(n, offset)
    steps.push({ n, offset, due, sent, calls })
  }
  await Promise.race([
    drain(),
    waitUntil(24000).then((): never => {
      throw new Error('Terminal still parsing at 24 s')
    })
  ])
  const drained = now()
  await waitUntil(Math.max(9000, drained + 750))
  running = false
  await waitUntil(now() + 120)
  return { startMs: performance.timeOrigin + start, ticks, steps, drained }
}

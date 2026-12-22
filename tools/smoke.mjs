import { writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { AndroidController } from '../plugin/lib/device.js'

const controller = new AndroidController({
  stateDir: fileURLToPath(new URL('./state-test', import.meta.url)),
  logger: console,
})

const status = JSON.parse(await controller.status())
console.log('STATUS', JSON.stringify(status, null, 2))

if (status.connected) {
  await controller.exclusive(async () => {
    const device = await controller.resolve()
    console.log('RESOLVED', device.serial, device.transport)
    await controller.ensureAwake(device.serial)
    const shot = await controller.capture(device.serial)
    await writeFile(fileURLToPath(new URL('./state-test/last.png', import.meta.url)), shot.png)
    console.log('SHOT', shot.width, 'x', shot.height, shot.png.length, 'bytes')
    console.log('FOREGROUND', await controller.foreground(device.serial))
    try {
      const dump = await controller.uiDump(device.serial)
      console.log('UI', dump.nodes.length, 'nodes')
      console.log(dump.text.split('\n').slice(0, 12).join('\n'))
    } catch (error) {
      // uiautomator 的 UiAutomation 与 GKD 等自动化工具互斥，dump 可能被
      // 系统杀掉；UI dump 不可用只记为跳过，不中断冒烟。
      console.log('UI skipped:', String(error?.message ?? error))
    }
  })
}

console.log('INSPECT', JSON.stringify(await controller.inspect(), null, 2))
process.exit(0)

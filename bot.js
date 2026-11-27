// Bot treo máy tu luyện cho mc.minerua.com (Minecraft Java 1.21.10)
const mineflayer = require('mineflayer')
const readline = require('readline')
const { once } = require('events')
const { setTimeout: delay } = require('timers/promises')

// Đọc file .env (nếu có). Mật khẩu để trong .env, KHÔNG ghi vào code.
try { process.loadEnvFile() } catch (err) { if (err.code !== 'ENOENT') throw err }

const CONFIG = {
  host: process.env.MC_HOST || 'mc.minerua.com',
  port: Number(process.env.MC_PORT || 25565),
  version: '1.21.10',
  username: process.env.MC_USERNAME || 'ChicKien',
  password: process.env.MC_PASSWORD
}

// Số slot ở đây đếm từ 0 (slot bạn đếm từ 1 thì trừ đi 1)
const SLOT = {
  compass: 4, // ô thứ 5 trên thanh đồ
  rpg: 21,    // ống nhòm "Chế độ RPG" (ô thứ 22)
  tuTien: 13, // máy chủ "Tu Tiên" (ô thứ 14)
  door: 19    // cánh cửa vào máy chủ (ô thứ 20)
}

if (!CONFIG.password) {
  console.error('❌ Chưa có mật khẩu. Tạo file .env với dòng: MC_PASSWORD=mat_khau_cua_ban')
  process.exit(1)
}

let bot = null
let failures = 0 // số lần kết nối hỏng liên tiếp, dùng để giãn thời gian thử lại
let stopping = false

const log = (...args) => console.log(`[${new Date().toLocaleTimeString('vi-VN')}]`, ...args)

function createBot () {
  const current = mineflayer.createBot({
    host: CONFIG.host,
    port: CONFIG.port,
    username: CONFIG.username,
    version: CONFIG.version,
    auth: 'offline'
  })
  bot = current

  const session = new AbortController() // huỷ mọi việc đang chờ khi mất kết nối
  const { signal } = session
  let cultivating = false
  let checkingPassword = false

  const sleep = (ms) => delay(ms, undefined, { signal })

  // Chờ một sự kiện của bot, quá thời gian thì báo lỗi
  function waitFor (event, ms, what) {
    const timeout = AbortSignal.timeout(ms)
    const promise = once(current, event, { signal: AbortSignal.any([signal, timeout]) })
      .catch(err => { throw timeout.aborted ? new Error(`Quá thời gian chờ ${what}`) : err })
    promise.catch(() => {}) // tránh lỗi "unhandled" nếu bước trước đó đã hỏng
    return promise
  }

  async function waitUntil (check, ms, what) {
    const end = Date.now() + ms
    while (Date.now() < end) {
      const value = check()
      if (value) return value
      await sleep(250)
    }
    throw new Error(`Quá thời gian chờ ${what}`)
  }

  function printWindow (window) {
    for (let i = 0; i < window.inventoryStart; i++) {
      const item = window.slots[i]
      if (item && !item.name.includes('glass_pane')) log(`    ô ${i + 1}: ${item.name}`)
    }
  }

  // Chờ vật phẩm hiện ra trong menu rồi bấm chuột trái
  async function clickSlot (window, slot, expected, label) {
    let item
    try {
      item = await waitUntil(() => window.slots[slot], 10000, `vật phẩm "${label}"`)
      if (!item.name.includes(expected)) throw new Error(`Ô ${slot + 1} là ${item.name}, không phải ${expected}`)
    } catch (err) {
      log('📋 Menu đang mở có:')
      printWindow(window)
      throw err
    }
    await sleep(1000)
    log(`🖱️  Chọn ${label} (ô ${slot + 1})`)
    await current.clickWindow(slot, 0, 0)
  }

  // Cầm la bàn, chuột phải để mở menu chọn chế độ chơi
  async function openMainMenu () {
    for (let attempt = 1; attempt <= 5; attempt++) {
      await waitUntil(() => current.inventory.slots[36 + SLOT.compass]?.name === 'compass', 30000,
        'la bàn ở ô 5 (kiểm tra xem /login đã thành công chưa)')
      current.setQuickBarSlot(SLOT.compass)
      await sleep(1000)

      const opened = waitFor('windowOpen', 5000, 'menu chọn chế độ chơi')
      log(`🧭 Chuột phải la bàn (lần ${attempt})`)
      current.activateItem()
      try {
        const [window] = await opened
        return window
      } catch (err) {
        if (signal.aborted) throw err
        current.deactivateItem()
        await sleep(2000)
      }
    }
    throw new Error('Không mở được menu chọn chế độ chơi')
  }

  async function joinAndCultivate () {
    await sleep(3000)
    log('🔑 Đăng nhập...')
    checkingPassword = true
    current.chat(`/login ${CONFIG.password}`)
    await sleep(5000)
    checkingPassword = false

    const mainMenu = await openMainMenu()
    // Tìm ống nhòm theo tên, phòng khi server đổi vị trí
    const spyglass = mainMenu.slots.findIndex((item, i) => i < mainMenu.inventoryStart && item?.name === 'spyglass')
    const serverMenuOpened = waitFor('windowOpen', 20000, 'menu chọn máy chủ')
    await clickSlot(mainMenu, spyglass >= 0 ? spyglass : SLOT.rpg, 'spyglass', 'Chế độ RPG')
    const [serverMenu] = await serverMenuOpened

    const doorMenuOpened = waitFor('windowOpen', 20000, 'menu Tu Tiên')
    await clickSlot(serverMenu, SLOT.tuTien, 'head', 'Tu Tiên')
    const [doorMenu] = await doorMenuOpened

    // Phải đăng ký chờ TRƯỚC khi bấm cửa, vì việc chuyển server có thể rất nhanh
    const switched = waitFor('login', 60000, 'chuyển sang máy chủ Tu Tiên')
    await clickSlot(doorMenu, SLOT.door, 'door', 'cánh cửa vào máy chủ')
    await switched

    log('🚪 Đã vào máy chủ Tu Tiên, đợi tải thế giới...')
    await sleep(8000)
    current.chat('/tuluyen')
    cultivating = true
    failures = 0
    log('🧘 Đã gửi /tuluyen. Bot đang treo máy.')

    // Nếu sau đó bị chuyển server (bảo trì, bị đẩy về sảnh) thì vào lại từ đầu
    current.on('login', () => {
      log('⚠️  Bot bị chuyển server, kết nối lại để vào lại Tu Tiên...')
      current.quit()
    })
  }

  current.once('spawn', () => {
    log('✅ Đã vào sảnh')
    joinAndCultivate().catch(err => {
      if (signal.aborted) return
      log(`❌ ${err.message}`)
      current.quit()
    })
  })

  // Không đi lại trong lúc proxy đang chuyển server, tránh bị kick
  current._client.on('start_configuration', () => { current.physicsEnabled = false })
  current.on('login', () => { current.physicsEnabled = true })

  current.on('resourcePack', () => current.acceptResourcePack())

  current.on('death', async () => {
    if (!cultivating) return
    log('💀 Bot chết, hồi sinh rồi tu luyện lại...')
    try {
      await sleep(8000)
      current.chat('/tuluyen')
    } catch (err) {}
  })

  function stopIfWrongPassword (text) {
    if (!/sai mật khẩu|mật khẩu (không đúng|không chính xác|sai)|(wrong|incorrect) password/i.test(text.normalize('NFC'))) return
    log('⛔ Server báo sai mật khẩu. Dừng bot để tránh bị khoá. Hãy sửa file .env.')
    stopping = true
    current.quit()
    process.exitCode = 1
    input.close()
  }

  current.on('messagestr', (message) => {
    log(`💬 ${message}`)
    if (checkingPassword) stopIfWrongPassword(message)
  })

  current.on('kicked', (reason) => {
    const text = typeof reason === 'string' ? reason : JSON.stringify(reason)
    log(`👢 Bị kick: ${text}`)
    if (checkingPassword) stopIfWrongPassword(text)
  })

  current.on('error', (err) => log(`❗ Lỗi: ${err.message}`))

  // Chỉ kết nối lại ở đây (sự kiện 'end' luôn chạy sau lỗi/kick) để không tạo 2 bot
  current.once('end', (reason) => {
    session.abort()
    if (stopping) return
    const seconds = Math.min(15 * 2 ** failures, 300)
    failures++
    log(`🔁 Mất kết nối (${reason}). Thử lại sau ${seconds}s...`)
    setTimeout(createBot, seconds * 1000)
  })
}

// Gõ vào cửa sổ chạy bot để gửi chat/lệnh, ví dụ: /tuluyen
const input = readline.createInterface({ input: process.stdin })
input.on('line', (line) => {
  const text = line.trim()
  if (text && bot?.entity) bot.chat(text)
})

process.on('SIGINT', () => {
  log('👋 Tắt bot')
  stopping = true
  try { bot?.quit() } catch (err) {}
  process.exit(0)
})

createBot()

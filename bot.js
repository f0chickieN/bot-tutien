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
  // Số chunk bán kính server gửi về. 'tiny' của mineflayer = 6 chunk; Minecraft cho phép tối thiểu 2.
  viewDistance: Number(process.env.VIEW_DISTANCE) || 'tiny'
}

// Các tuỳ chọn giảm tải, mặc định TẮT (bot chạy y như cũ). Bật bằng cách đặt biến = 1.
const AFK_NO_PHYSICS = process.env.AFK_NO_PHYSICS === '1' // đứng yên hẳn khi treo máy, bỏ mô phỏng vật lý 20 lần/giây
const QUIET_CHAT = process.env.QUIET_CHAT === '1' // tài khoản phụ không nhận chat người chơi khi treo máy
const PACKET_STATS = process.env.PACKET_STATS === '1' // thống kê gói tin của tài khoản đầu, in mỗi 5 phút

const START_GAP = 30 // giây giữa lần vào server của 2 tài khoản liên tiếp
// Nếu bộ nhớ JavaScript vượt mức này (MB), cho 1 bot vào lại để giải phóng
const RECYCLE_HEAP_MB = Number(process.env.RECYCLE_HEAP_MB || 280)

// Số slot ở đây đếm từ 0 (slot bạn đếm từ 1 thì trừ đi 1)
const SLOT = {
  compass: 4, // ô thứ 5 trên thanh đồ
  rpg: 21,    // ống nhòm "Chế độ RPG" (ô thứ 22)
  tuTien: 13, // máy chủ "Tu Tiên" (ô thứ 14)
  door: 19    // cánh cửa vào máy chủ (ô thứ 20)
}

// Tài khoản 1: MC_USERNAME, MC_PASSWORD. Tài khoản 2 trở đi: MC_USERNAME_2, MC_PASSWORD_2, ...
function loadAccounts () {
  const list = []
  for (let i = 1; i <= 10; i++) {
    const suffix = i === 1 ? '' : `_${i}`
    const username = (process.env[`MC_USERNAME${suffix}`] || (i === 1 ? 'ChicKien' : '')).trim()
    const password = process.env[`MC_PASSWORD${suffix}`]
    if (!username && !password) continue
    if (!username || !password) {
      console.error(`⚠️  Bỏ qua tài khoản ${i}: thiếu MC_USERNAME${suffix} hoặc MC_PASSWORD${suffix}`)
      continue
    }
    if (list.some(a => a.username.toLowerCase() === username.toLowerCase())) {
      console.error(`⚠️  Bỏ qua tài khoản ${i}: tên ${username} bị trùng`)
      continue
    }
    list.push({ username, password, bot: null, failures: 0, stopped: false, cultivatingSince: null })
  }
  return list
}

const accounts = loadAccounts()
if (!accounts.length) {
  console.error('❌ Chưa có tài khoản nào. Cần khai báo MC_USERNAME và MC_PASSWORD (file .env hoặc biến môi trường).')
  process.exit(1)
}

let stopping = false
const packetStats = new Map() // tên gói tin -> { count, bytes }, chỉ dùng khi PACKET_STATS=1

const log = (...args) => console.log(`[${new Date().toLocaleTimeString('vi-VN')}]`, ...args)

function createBot (account) {
  if (stopping || account.stopped) return

  const isMain = account === accounts[0]
  const botLog = (...args) => log(`[${account.username}]`, ...args)
  const current = mineflayer.createBot({
    host: CONFIG.host,
    port: CONFIG.port,
    username: account.username,
    version: CONFIG.version,
    auth: 'offline',
    viewDistance: CONFIG.viewDistance,
    // Tắt các phần thư viện mà bot treo máy không dùng
    plugins: {
      particle: false, sound: false, title: false, tablist: false,
      boss_bar: false, scoreboard: false, team: false
    }
  })
  account.bot = current

    // Dọn thực thể ảo (sét Thiên Lôi, hologram...) tích tụ trong bot.entities
  const entityCleaner = setInterval(() => {
    if (!current.entity) return
    const keepIds = new Set([String(current.entity.id)])
    for (const player of Object.values(current.players)) {
      if (player?.entity?.id != null) keepIds.add(String(player.entity.id))
    }
    for (const id of Object.keys(current.entities)) {
      if (!keepIds.has(id)) delete current.entities[id]
    }
  }, 30 * 1000)
  current.once('end', () => clearInterval(entityCleaner))

  if (PACKET_STATS && isMain) {
    current._client.on('packet', (data, meta, buffer) => {
      const bytes = buffer?.length ?? meta.size ?? 0
      const entry = packetStats.get(meta.name)
      if (entry) {
        entry.count++
        entry.bytes += bytes
      } else {
        packetStats.set(meta.name, { count: 1, bytes })
      }
    })
  }

  const session = new AbortController() // huỷ mọi việc đang chờ khi mất kết nối
  const { signal } = session
  let cultivating = false
  let checkingPassword = false
  let respawning = false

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
      if (item && !item.name.includes('glass_pane')) botLog(`    ô ${i + 1}: ${item.name}`)
    }
  }

  // Chờ vật phẩm hiện ra trong menu rồi bấm chuột trái
  async function clickSlot (window, slot, expected, label) {
    let item
    try {
      item = await waitUntil(() => window.slots[slot], 10000, `vật phẩm "${label}"`)
      if (!item.name.includes(expected)) throw new Error(`Ô ${slot + 1} là ${item.name}, không phải ${expected}`)
    } catch (err) {
      botLog('📋 Menu đang mở có:')
      printWindow(window)
      throw err
    }
    await sleep(1000)
    botLog(`🖱️  Chọn ${label} (ô ${slot + 1})`)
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
      botLog(`🧭 Chuột phải la bàn (lần ${attempt})`)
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

  // AFK_NO_PHYSICS: đợi 10 giây cho bot rơi chạm đất, rồi nếu đang đứng trên đất thì dừng mô phỏng vật lý.
  // Bot vẫn gửi vị trí 1 lần/giây như cũ, chỉ không tự tính rơi/va chạm 20 lần/giây nữa.
  async function freezeWhenSettled () {
    await sleep(10000)
    if (cultivating && !respawning && current.entity?.onGround) {
      current.physicsEnabled = false
      botLog('🪨 Đứng yên hẳn (AFK_NO_PHYSICS)')
    }
  }

  // Sau khi treo máy, áp dụng các tuỳ chọn giảm tải đã bật. Lỗi ở đây không được làm bot thoát.
  function reduceLoad () {
    try {
      if (QUIET_CHAT && !isMain) current.setSettings({ chat: 'commandsOnly' }) // lệnh và thông báo hệ thống vẫn nhận
    } catch (err) {
      botLog(`⚠️  Không đổi được cài đặt chat: ${err.message}`)
    }
    if (AFK_NO_PHYSICS) freezeWhenSettled().catch(() => {})
  }

  async function joinAndCultivate () {
    await sleep(3000)
    botLog('🔑 Đăng nhập...')
    checkingPassword = true
    current.chat(`/login ${account.password}`)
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
    if (signal.aborted) return

    // Đăng ký ngay sau khi sang Tu Tiên để bắt được nếu bị đẩy về sảnh trong lúc chờ tải thế giới
    current.once('login', () => {
      botLog('⚠️  Bot bị chuyển server, kết nối lại để vào lại Tu Tiên...')
      current.quit()
    })

    botLog('🚪 Đã vào máy chủ Tu Tiên, đợi tải thế giới...')
    await sleep(8000)
    current.chat('/tuluyen')
    cultivating = true
    account.failures = 0
    account.cultivatingSince = Date.now()
    botLog('🧘 Đã gửi /tuluyen. Bot đang treo máy.')
    reduceLoad()
  }

  current.once('spawn', () => {
    botLog('✅ Đã vào sảnh')
    joinAndCultivate().catch(err => {
      if (signal.aborted) return
      botLog(`❌ ${err.message}`)
      current.quit()
    })
  })

  // Không đi lại trong lúc proxy đang chuyển server, tránh bị kick
  current._client.on('start_configuration', () => { current.physicsEnabled = false })
  current.on('login', () => {
    current.physicsEnabled = true
    // Thư viện giữ lại 1024 tin chat gần nhất (chỉ để báo cáo người chơi), bot không cần
    const history = current._client._lastChatHistory
    if (history) {
      history.capacity = 0
      history.length = 0
    }
  })

  current.on('resourcePack', () => current.acceptResourcePack())

  current.on('death', async () => {
    if (!cultivating || respawning) return
    respawning = true
    if (AFK_NO_PHYSICS) current.physicsEnabled = true // hồi sinh và rơi chạm đất như bình thường
    botLog('💀 Bot chết, hồi sinh rồi tu luyện lại...')
    try {
      await sleep(8000)
      current.chat('/tuluyen')
    } catch (err) {
    } finally {
      respawning = false
    }
    if (AFK_NO_PHYSICS) freezeWhenSettled().catch(() => {})
  })

  function stopIfWrongPassword (text) {
    if (!/sai mật khẩu|mật khẩu (không đúng|không chính xác|sai)|(wrong|incorrect) password/i.test(text.normalize('NFC'))) return
    botLog('⛔ Server báo sai mật khẩu. Dừng tài khoản này để tránh bị khoá. Hãy kiểm tra lại mật khẩu.')
    account.stopped = true
    current.quit()
    if (accounts.every(a => a.stopped)) input.close()
  }

  current.on('messagestr', (message) => {
    // Khi đã treo máy, chỉ in chat của tài khoản đầu tiên cho đỡ lặp
    if (isMain || !cultivating) botLog(`💬 ${message}`)
    if (checkingPassword) stopIfWrongPassword(message)
  })

  current.on('kicked', (reason) => {
    const text = typeof reason === 'string' ? reason : JSON.stringify(reason)
    botLog(`👢 Bị kick: ${text}`)
    if (checkingPassword) stopIfWrongPassword(text)
  })

  current.on('error', (err) => botLog(`❗ Lỗi: ${err.message}`))

  // Chỉ kết nối lại ở đây (sự kiện 'end' luôn chạy sau lỗi/kick) để không tạo 2 bot
  current.once('end', (reason) => {
    session.abort()
    current.removeAllListeners()
    current.on('error', () => {}) // Giữ lại để tránh crash nếu socket ném lỗi muộn sau khi đóng
    current._client?.on('error', () => {})
    account.bot = null
    account.cultivatingSince = null
    if (stopping || account.stopped) return
    // Mỗi tài khoản lệch nhau 10s để không vào lại cùng lúc
    const seconds = Math.min(15 * 2 ** account.failures, 300) + 10 * accounts.indexOf(account)
    account.failures++
    botLog(`🔁 Mất kết nối (${reason}). Thử lại sau ${seconds}s...`)
    setTimeout(() => createBot(account), seconds * 1000)
  })
}

// Gõ vào cửa sổ chạy bot: "/lenh" gửi bằng tài khoản đầu, "TenTaiKhoan: /lenh" gửi bằng tài khoản đó
const input = readline.createInterface({ input: process.stdin })
input.on('line', (line) => {
  const match = line.trim().match(/^(\w+):\s*(.+)$/)
  const account = match ? accounts.find(a => a.username.toLowerCase() === match[1].toLowerCase()) : accounts[0]
  const text = match ? match[2] : line.trim()
  if (text && account?.bot?.entity && account.bot.physicsEnabled) {
    account.bot.chat(text)
  }
})

function shutdown () {
  log('👋 Tắt bot')
  stopping = true
  for (const account of accounts) {
    try { account.bot?.quit() } catch (err) {}
  }
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

const toMB = (bytes) => Math.round(bytes / 1024 / 1024)
const count = (object) => Object.keys(object || {}).length

let lastCpu = process.cpuUsage()
let lastCpuAt = performance.now()

// Báo RAM, CPU mỗi 5 phút, kèm số liệu để tìm chỗ tốn tài nguyên
setInterval(() => {
  const memory = process.memoryUsage()
  const cpu = process.cpuUsage(lastCpu)
  const vcpu = (cpu.user + cpu.system) / 1000 / (performance.now() - lastCpuAt)
  lastCpu = process.cpuUsage()
  lastCpuAt = performance.now()
  log(`📊 RAM ${toMB(memory.rss)} MB | heap ${toMB(memory.heapUsed)} MB | ngoài heap ${toMB(memory.external)} MB | ` +
    `CPU ${vcpu.toFixed(3)} vCPU`)
  for (const { username, bot } of accounts) {
    if (!bot?._client) continue
    const listeners = (emitter) => emitter.eventNames().reduce((sum, name) => sum + emitter.listenerCount(name), 0)
    log(`📊 [${username}] thực thể ${count(bot.entities)} | người chơi ${count(bot.players)} | ` +
      `chunk ${bot.world?.getColumns?.().length ?? 0} | tầm nhìn server ${bot.game?.serverViewDistance ?? '?'} | ` +
      `listener ${listeners(bot)}/${listeners(bot._client)}`)
  }
  if (packetStats.size) {
    const top = [...packetStats].sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 10)
    const total = [...packetStats.values()].reduce((sum, s) => sum + s.count, 0)
    log(`📦 [${accounts[0].username}] ${total} gói tin/5 phút, nặng nhất: ` +
      top.map(([name, s]) => `${name} ${s.count}× ${Math.round(s.bytes / 1024)}KB`).join(' | '))
    packetStats.clear()
  }
}, 5 * 60 * 1000).unref()

// Phòng sập vì đầy bộ nhớ: cho bot treo máy lâu nhất vào lại, tối đa 10 phút một lần
let lastRecycle = 0
setInterval(() => {
  const heap = toMB(process.memoryUsage().heapUsed)
  if (heap < RECYCLE_HEAP_MB || Date.now() - lastRecycle < 10 * 60 * 1000) return
  const oldest = accounts
    .filter(a => a.cultivatingSince && a.bot)
    .sort((a, b) => a.cultivatingSince - b.cultivatingSince)[0]
  if (!oldest) return
  lastRecycle = Date.now()
  log(`♻️  Heap ${heap} MB, cho ${oldest.username} vào lại để giải phóng bộ nhớ`)
  oldest.cultivatingSince = null
  oldest.bot.quit()
}, 60 * 1000).unref()

log(`▶️  Chạy ${accounts.length} tài khoản: ${accounts.map(a => a.username).join(', ')}`)
accounts.forEach((account, i) => setTimeout(() => createBot(account), i * START_GAP * 1000))

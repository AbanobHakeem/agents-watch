package dev.agentwatch.phone

import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.ByteBuffer
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

/**
 * A small proxy on the phone itself, at https://127.0.0.1:7319. The page, the background checks
 * and push registration all go through it, so the page's address never changes. For each
 * connection it goes straight to the computer when the phone is on the same network, and through
 * the relay otherwise.
 *
 * It only passes bytes along: the TLS connection runs from here to the computer, pinned to the
 * paired certificate, so the relay sees nothing it can read.
 */
object PhoneProxy {
    private const val PORT = 7319
    /** How long a "same network or not" answer is trusted. */
    private const val SAME_NETWORK_MS = 15_000L

    private var server: ServerSocket? = null
    @Volatile private var target: Pairing? = null
    private var tunnel: RelayTunnel? = null
    @Volatile private var sameNetwork: Pair<Boolean, Long> = false to 0L

    /** The address to reach this pairing's computer at, starting the proxy if need be. */
    @Synchronized
    fun url(pairing: Pairing): String {
        val now = target
        if (now == null || now.url != pairing.url || now.room != pairing.room || now.fingerprint != pairing.fingerprint) {
            tunnel?.close()
            tunnel = if (pairing.room != null && pairing.relay != null) RelayTunnel(pairing.relay, pairing.room) else null
            target = pairing
            sameNetwork = false to 0L
        }
        val socket = server ?: start().also { server = it }
        return "https://127.0.0.1:${socket.localPort}/"
    }

    /** Whether the last connection went through the relay, for telling you what to check. */
    val viaRelay: Boolean get() = !sameNetwork.first && tunnel != null

    private fun start(): ServerSocket {
        val loopback = InetAddress.getByName("127.0.0.1")
        // The same port each time keeps the page's saved settings; another if something holds it.
        val socket = try {
            ServerSocket(PORT, 50, loopback)
        } catch (e: IOException) {
            ServerSocket(0, 50, loopback)
        }
        thread(isDaemon = true, name = "proxy") {
            while (true) {
                val client = try {
                    socket.accept()
                } catch (e: IOException) {
                    break
                }
                thread(isDaemon = true, name = "proxy-stream") {
                    // One bad connection must never end the app.
                    try {
                        serve(client)
                    } catch (e: Throwable) {
                        client.closeQuietly()
                    }
                }
            }
        }
        return socket
    }

    private fun serve(client: Socket) {
        val pairing = target ?: return client.closeQuietly()
        val direct = if (onSameNetwork(pairing)) connectDirect(pairing) else null
        if (direct != null) return pipe(client, direct)
        val relay = synchronized(this) { tunnel }
        if (relay == null) return client.closeQuietly()
        relay.carry(client)
    }

    private fun connectDirect(pairing: Pairing): Socket? = try {
        val uri = android.net.Uri.parse(pairing.url)
        Socket().apply { connect(InetSocketAddress(uri.host, if (uri.port > 0) uri.port else 443), 1_500) }
    } catch (e: IOException) {
        sameNetwork = false to System.currentTimeMillis()
        null
    }

    /**
     * Whether the computer answers directly with the paired certificate. Checking the certificate,
     * not just the address, matters: another Wi-Fi may have a different device at the same address.
     */
    private fun onSameNetwork(pairing: Pairing): Boolean {
        val (yes, at) = sameNetwork
        if (System.currentTimeMillis() - at < SAME_NETWORK_MS) return yes
        val found = try {
            val conn = Connection.openDirect(pairing.url, pairing.fingerprint)
            conn.connectTimeout = 1_200
            conn.connect()
            conn.disconnect()
            true
        } catch (e: Exception) {
            false
        }
        sameNetwork = found to System.currentTimeMillis()
        return found
    }

    private fun pipe(a: Socket, b: Socket) {
        fun copy(from: Socket, to: Socket) {
            try {
                from.getInputStream().copyTo(to.getOutputStream())
            } catch (e: IOException) {
                // One side went away.
            } finally {
                a.closeQuietly()
                b.closeQuietly()
            }
        }
        thread(isDaemon = true, name = "proxy-up") { copy(a, b) }
        copy(b, a)
    }
}

private fun Socket.closeQuietly() {
    try {
        close()
    } catch (_: IOException) {
        // Already closed.
    }
}

/**
 * The phone's end of the tunnel through the relay: one WebSocket carrying every stream, as frames
 * of [stream u32][kind u8][bytes]. See relay/src/tunnel.ts.
 */
class RelayTunnel(private val relay: String, private val room: String) {
    private val client = OkHttpClient.Builder()
        .pingInterval(25, TimeUnit.SECONDS)
        .connectTimeout(8, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()
    private val streams = ConcurrentHashMap<Int, Socket>()
    private val next = AtomicInteger(1)
    private var ws: WebSocket? = null
    @Volatile private var closed = false

    /** Carries one local connection through the relay until either end closes it. Blocks. */
    fun carry(local: Socket) {
        val ws = socket() ?: return local.closeQuietly()
        val id = next.getAndIncrement()
        streams[id] = local
        ws.send(frame(id, OPEN))
        val buffer = ByteArray(32 * 1024)
        try {
            val input = local.getInputStream()
            while (true) {
                val n = input.read(buffer)
                if (n < 0) break
                if (!ws.send(frame(id, DATA, buffer, n))) break
            }
        } catch (e: IOException) {
            // The page closed it.
        }
        if (streams.remove(id) != null) ws.send(frame(id, END))
        local.closeQuietly()
        idleLater()
    }

    fun close() {
        closed = true
        synchronized(this) {
            ws?.close(1000, null)
            ws = null
        }
        dropAll()
    }

    /** Opens the WebSocket if it is not open, and waits for it. Null when the relay cannot be reached. */
    @Synchronized
    private fun socket(): WebSocket? {
        ws?.let { return it }
        if (closed) return null
        val opened = CountDownLatch(1)
        var ok = false
        val request = Request.Builder().url("https://$relay/tunnel/$room?role=phone").build()
        val socket = client.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                ok = true
                opened.countDown()
            }

            override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                try {
                    receive(bytes)
                } catch (e: Exception) {
                    // A bad frame must not end the app.
                }
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
                gone(webSocket)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = gone(webSocket)

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                opened.countDown()
                gone(webSocket)
            }
        })
        opened.await(10, TimeUnit.SECONDS)
        if (!ok) {
            socket.cancel()
            return null
        }
        ws = socket
        return socket
    }

    private fun gone(webSocket: WebSocket) {
        synchronized(this) { if (ws === webSocket) ws = null else return }
        dropAll()
    }

    private fun dropAll() {
        for (id in streams.keys.toList()) streams.remove(id)?.closeQuietly()
    }

    /** With nothing open for a minute, let the WebSocket go, so it does not keep the radio awake. */
    private fun idleLater() {
        if (streams.isNotEmpty()) return
        thread(isDaemon = true) {
            try {
                Thread.sleep(60_000)
                synchronized(this) {
                    if (streams.isEmpty()) {
                        ws?.close(1000, "idle")
                        ws = null
                    }
                }
            } catch (_: Exception) {
                // Interrupted or already closed: nothing to do.
            }
        }
    }

    private fun receive(bytes: ByteString) {
        if (bytes.size < 5) return
        val data = bytes.toByteArray()
        val id = ByteBuffer.wrap(data).int
        val kind = data[4].toInt()
        val local = streams[id] ?: return
        when (kind) {
            DATA -> try {
                local.getOutputStream().write(data, 5, data.size - 5)
            } catch (e: IOException) {
                streams.remove(id)
                local.closeQuietly()
                ws?.send(frame(id, END))
            }
            END -> {
                streams.remove(id)
                local.closeQuietly()
            }
        }
    }

    private fun frame(id: Int, kind: Int, data: ByteArray? = null, length: Int = 0): ByteString {
        val out = ByteBuffer.allocate(5 + length)
        out.putInt(id)
        out.put(kind.toByte())
        if (data != null) out.put(data, 0, length)
        return out.array().toByteString()
    }

    private companion object {
        const val OPEN = 1
        const val DATA = 2
        const val END = 3
    }
}

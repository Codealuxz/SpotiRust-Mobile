import Foundation
import UIKit
import AVFoundation
import MediaPlayer
import MediaAccessibility
import Capacitor
import SpotiRustDSP

// Lecture tenue par l'app elle-même : tant que WebKit joue le son, iOS lui laisse l'écran verrouillé
// (pochette grise, état en pause) et la « Musique tactile » ne voit jamais l'ISRC.
// Les titres suivants sont préparés à l'avance pour enchaîner même quand le JS est suspendu en arrière-plan.
@objc(NativePlayerPlugin)
public class NativePlayerPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "NativePlayerPlugin"
    public let jsName = "NativePlayer"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "has", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "prepare", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "load", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setUpcoming", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setRepeatOne", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "play", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pause", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "seek", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setRate", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setEffects", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setIsrc", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getState", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "hapticsStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setRemote", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearRemote", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setCrossfade", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setMix", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "mixState", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setVolume", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pluginLoad", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pluginUnload", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pluginsActivate", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pluginSet", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pluginClear", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pluginOutputs", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pluginFailures", returnType: CAPPluginReturnPromise)
    ]

    private struct Item {
        let id: String
        let key: String
        let title: String
        let artist: String
        let album: String
        let artwork: String?
        var isrc: String?

        init?(_ object: JSObject) {
            guard let id = object["id"] as? String else { return nil }
            self.id = id
            key = object["key"] as? String ?? id
            title = object["title"] as? String ?? ""
            artist = object["artist"] as? String ?? ""
            album = object["album"] as? String ?? ""
            artwork = object["artwork"] as? String
            isrc = NativePlayerPlugin.cleanIsrc(object["isrc"] as? String)
        }

        var json: [String: Any] { ["id": id, "key": key] }
        // Un podcast n'est ni fondu ni mixé avec ce qui l'entoure.
        var isSpeech: Bool { id.hasPrefix("ep_") }
    }

    // Budget disque des titres prêts à jouer (Opus en CAF, environ 1 Mo par minute) : rejouer un titre ne retélécharge rien.
    private static let cacheBudgetBytes: Int64 = 3 * 1024 * 1024 * 1024
    private static let downloadTimeout: TimeInterval = 60
    private static let extensions = ["caf", "m4a", "mp3", "wav"]
    private static let tickSeconds = 0.25
    private static let historyLimit = 2
    private static let fadeTickSeconds = 0.05
    private static let minimumFadeSeconds = 0.3
    // Freinage et démarrage de platine, comme au bureau.
    private static let brakeSeconds = 0.3
    private static let startSeconds = 0.15
    // Au-delà de cet écart de tempo, caler le titre entrant s'entendrait : on casse le rythme au lieu de le fondre.
    private static let mixSyncMax = 0.08
    private static let mixReturnSeconds = 8.0
    private static let mixAutoSeconds = [6.0, 8.0, 10.0]
    private static let mixBrakeSeconds = 1.1
    private static let tempoClipSeconds = 24.0

    private let engine = AVAudioEngine()
    // Deux platines devant la même chaîne : pendant un fondu, le titre suivant démarre sur l'autre.
    private let decks = [AVAudioPlayerNode(), AVAudioPlayerNode()]
    // Chaque platine a sa vitesse (tempo calé) et son traitement de fondu.
    private let deckSpeeds = [AVAudioUnitVarispeed(), AVAudioUnitVarispeed()]
    private let deckShapers = [DeckAudioUnit.makeNode(), DeckAudioUnit.makeNode()]
    private let deckMixer = AVAudioMixerNode()
    private var active = 0
    private var deckFormats: [AVAudioFormat?] = [nil, nil]
    private var node: AVAudioPlayerNode { decks[active] }
    private let effects = EffectsAudioUnit.makeNode()
    private let timePitch = AVAudioUnitTimePitch()
    private let varispeed = AVAudioUnitVarispeed()
    private let work = DispatchQueue(label: "fr.codealuxz.spotirust.audio-prep", qos: .userInitiated)

    private var file: AVAudioFile?
    private var item: Item?
    private var upcoming: [Item] = []
    private var history: [Item] = []
    private var connectedFormat: AVAudioFormat?
    private var startFrame: AVAudioFramePosition = 0
    private var pausedFrame: AVAudioFramePosition = 0
    private var playing = false
    private var generation = 0
    private var rate: Float = 1
    private var preservePitch = true
    private var repeatOne = false
    private var ticker: Timer?
    private var info: [String: Any] = [:]
    private var artworkUrl: String?
    private var commandsReady = false
    private var hapticsToken: Any?
    // Lecture sur un autre appareil (PC) pilotée d'ici : l'écran verrouillé montre ce titre et ses boutons le commandent.
    private var remoteMode = false
    private var remoteItem: Item?
    private var remoteDuration: Double = 0
    private var remotePosition: Double = 0
    private var remotePlaying = false
    // Appareil relu par le natif (app en arrière-plan) : la montre affiche le bon nom même sans la page.
    private var remoteDevice: [String: Any] = [:]
    // Lu par la montre (WatchPlugin) : même état que l'écran verrouillé.
    static weak var shared: NativePlayerPlugin?
    var onPublish: (() -> Void)?
    private(set) var artworkImage: UIImage?
    private var remotePositionAt = Date()
    private var remoteNow: Double {
        guard remotePlaying else { return remotePosition }
        let value = remotePosition + Date().timeIntervalSince(remotePositionAt)
        return remoteDuration > 0 ? min(value, remoteDuration) : value
    }
    // App en arrière-plan, la WebView est gelée : c'est le natif qui relit /me/player pour l'écran verrouillé.
    private var remoteToken: String?
    private var remoteTokenExpiry: Date = .distantPast
    private var remotePollTimer: Timer?
    private var inBackground = false
    private static let remotePollSeconds: TimeInterval = 15
    private static let remotePollPausedSeconds: TimeInterval = 30
    // Un moteur qui tourne à vide fait croire à iOS que le son joue encore : l'écran verrouillé reste sur « lecture ».
    // On le coupe dès la pause, puis on rend la session audio au bout d'un moment pour que le lecteur disparaisse.
    private static let releaseSessionSeconds: TimeInterval = 10 * 60
    private var idleTimer: Timer?

    private struct Fade {
        let deck: Int
        let scheduledFrom: AVAudioFramePosition
        let beginFrame: AVAudioFramePosition
        let endFrame: AVAudioFramePosition
    }
    private enum MixKind: UInt32 {
        case plain = 0, blend, rise, sink, echo, brake
        var name: String { ["plain", "blend", "rise", "sink", "echo", "brake"][Int(rawValue)] }
    }
    // Enchaînement décidé d'avance : l'écran peut l'annoncer, et il ne change pas en route.
    private struct MixPlan {
        let from: String
        let to: String
        let kind: MixKind
        let seconds: Double
        let deckRate: Double
        let beat: Double
    }
    private var mixOn = false
    private var mixFixedSeconds: Double = 0
    private var mixPlan: MixPlan?
    private var lastMixKind: MixKind?
    private var tempos: [String: Double] = [:]
    private var measuring: Set<String> = []
    // Vitesse propre à la platine active : calée sur l'autre titre, puis ramenée doucement à 1.
    private var deckRate: Double = 1
    private var deckRateStep: Double = 0
    private var vinyl = false
    private var braking = false
    private var brakeTurn = 0
    private var crossfadeSeconds: Double = 0
    private var fade: Fade?
    private var fadeTimer: Timer?
    private var unreadableNext: String?

    override public func load() {
        Self.shared = self
        for deck in decks { engine.attach(deck) }
        for unit in deckSpeeds { engine.attach(unit) }
        for unit in deckShapers { engine.attach(unit) }
        engine.attach(deckMixer)
        engine.attach(effects)
        engine.attach(timePitch)
        engine.attach(varispeed)
        engine.connect(timePitch, to: varispeed, format: nil)
        engine.connect(varispeed, to: engine.mainMixerNode, format: nil)
        applyRate()

        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(interrupted), name: AVAudioSession.interruptionNotification, object: AVAudioSession.sharedInstance())
        center.addObserver(self, selector: #selector(routeChanged), name: AVAudioSession.routeChangeNotification, object: AVAudioSession.sharedInstance())
        center.addObserver(self, selector: #selector(engineReset), name: .AVAudioEngineConfigurationChange, object: engine)
        center.addObserver(self, selector: #selector(wentBackground), name: UIApplication.didEnterBackgroundNotification, object: nil)
        center.addObserver(self, selector: #selector(cameForeground), name: UIApplication.willEnterForegroundNotification, object: nil)
        if #available(iOS 18.0, *) {
            center.addObserver(self, selector: #selector(hapticsChanged), name: MAMusicHapticsManager.activeStatusDidChangeNotification, object: nil)
            hapticsToken = MAMusicHapticsManager.shared.addStatusObserver { [weak self] code, active in
                self?.notifyListeners("hapticsTrack", data: ["isrc": code, "active": active])
            }
        }
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
    }

    // MARK: fichiers

    private static func cleanIsrc(_ code: String?) -> String? {
        guard let code = code?.trimmingCharacters(in: .whitespaces).uppercased(), !code.isEmpty else { return nil }
        return code
    }

    private static var folder: URL {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("NativeAudio", isDirectory: true)
        try? FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
        return base
    }

    private static func safeName(_ id: String) -> String? {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_"))
        let name = String(id.unicodeScalars.filter { allowed.contains($0) })
        return name.isEmpty ? nil : String(name.prefix(96))
    }

    static func audioFile(for id: String) -> URL? { existingFile(id) }

    private static func existingFile(_ id: String) -> URL? {
        guard let name = safeName(id) else { return nil }
        for ext in extensions {
            let url = folder.appendingPathComponent("\(name).\(ext)")
            if FileManager.default.fileExists(atPath: url.path) { return url }
        }
        return nil
    }

    private static func rawExtension(_ data: Data) -> String? {
        let head = [UInt8](data.prefix(12))
        guard head.count >= 12 else { return nil }
        if head[4...7] == [0x66, 0x74, 0x79, 0x70] { return "m4a" }
        if head[0...2] == [0x49, 0x44, 0x33] || (head[0] == 0xFF && head[1] & 0xE0 == 0xE0) { return "mp3" }
        if head[0...3] == [0x52, 0x49, 0x46, 0x46] { return "wav" }
        if head[0...3] == [0x63, 0x61, 0x66, 0x66] { return "caf" }
        return nil
    }

    private static func duration(of url: URL) throws -> Double {
        let audio = try AVAudioFile(forReading: url)
        return Double(audio.length) / audio.processingFormat.sampleRate
    }

    private static func trimCache(keeping keep: Set<String>) {
        let manager = FileManager.default
        let keys: [URLResourceKey] = [.contentModificationDateKey, .fileSizeKey]
        guard let entries = try? manager.contentsOfDirectory(at: folder, includingPropertiesForKeys: keys) else { return }
        let files = entries.map { url -> (url: URL, date: Date, size: Int64) in
            let values = try? url.resourceValues(forKeys: Set(keys))
            return (url, values?.contentModificationDate ?? .distantPast, Int64(values?.fileSize ?? 0))
        }.sorted { $0.date < $1.date }
        var total = files.reduce(0) { $0 + $1.size }
        for file in files where total > cacheBudgetBytes && !keep.contains(file.url.deletingPathExtension().lastPathComponent) {
            try? manager.removeItem(at: file.url)
            total -= file.size
        }
    }

    @objc func has(_ call: CAPPluginCall) {
        guard let id = call.getString("id") else { return call.reject("id manquant") }
        work.async {
            guard let url = Self.existingFile(id), let duration = try? Self.duration(of: url) else { return call.resolve(["ready": false]) }
            try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: url.path)
            call.resolve(["ready": true, "duration": duration])
        }
    }

    @objc func prepare(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), let name = Self.safeName(id) else { return call.reject("id manquant") }
        let keep = Set([item?.id, upcoming.first?.id].compactMap { $0 }.compactMap(Self.safeName)).union([name])
        if let encoded = call.getString("data") {
            guard let data = Data(base64Encoded: encoded) else { return call.reject("flux audio illisible") }
            return work.async { self.store(data, name: name, keep: keep, call: call) }
        }
        guard let address = call.getString("url"), let url = URL(string: address), url.scheme == "https" else { return call.reject("adresse du flux manquante") }
        var request = URLRequest(url: url, timeoutInterval: Self.downloadTimeout)
        if let token = call.getString("token") { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        URLSession.shared.dataTask(with: request) { [weak self] data, response, error in
            guard let self else { return }
            if let error { return call.reject("téléchargement impossible : \(error.localizedDescription)", "network") }
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard status == 200, let data, !data.isEmpty else { return call.reject("Crossfade \(status)", String(status)) }
            self.work.async { self.store(data, name: name, keep: keep, call: call) }
        }.resume()
    }

    private func store(_ data: Data, name: String, keep: Set<String>, call: CAPPluginCall) {
        do {
            let url: URL
            if WebmOpus.isWebm(data) {
                url = Self.folder.appendingPathComponent("\(name).caf")
                try? FileManager.default.removeItem(at: url)
                try WebmOpus.convert(data, to: url)
            } else if let ext = Self.rawExtension(data) {
                url = Self.folder.appendingPathComponent("\(name).\(ext)")
                try data.write(to: url, options: .atomic)
            } else {
                return call.reject("format audio non reconnu")
            }
            let duration = try Self.duration(of: url)
            Self.trimCache(keeping: keep)
            call.resolve(["ready": true, "duration": duration])
        } catch {
            call.reject("préparation impossible : \(error.localizedDescription)")
        }
    }

    // MARK: lecture

    @objc func load(_ call: CAPPluginCall) {
        guard let object = call.getObject("item"), let next = Item(object) else { return call.reject("titre manquant") }
        let autoplay = call.getBool("autoplay") ?? true
        let position = call.getDouble("position") ?? 0
        DispatchQueue.main.async {
            do {
                if let current = self.item, current.id != next.id { self.remember(current) }
                try self.open(next, at: position, autoplay: autoplay, spin: true)
                call.resolve(self.state)
            } catch {
                call.reject("lecture impossible : \(error.localizedDescription)")
            }
        }
    }

    @objc func setUpcoming(_ call: CAPPluginCall) {
        let items = (call.getArray("items") as? [JSObject] ?? []).compactMap(Item.init)
        DispatchQueue.main.async {
            self.upcoming = items
            self.measureTempos()
            call.resolve()
        }
    }

    @objc func setRepeatOne(_ call: CAPPluginCall) {
        let on = call.getBool("on") ?? false
        DispatchQueue.main.async {
            self.repeatOne = on
            call.resolve()
        }
    }

    @objc func play(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.resume(spin: true)
            call.resolve(self.state)
        }
    }

    @objc func pause(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.halt(spin: true)
            call.resolve(self.state)
        }
    }

    @objc func seek(_ call: CAPPluginCall) {
        let position = call.getDouble("position") ?? 0
        DispatchQueue.main.async {
            self.seek(to: position)
            call.resolve(self.state)
        }
    }

    @objc func setRate(_ call: CAPPluginCall) {
        let value = Float(call.getDouble("rate") ?? 1)
        let keepPitch = call.getBool("preservePitch") ?? true
        DispatchQueue.main.async {
            self.rate = min(max(value, 0.25), 4)
            self.preservePitch = keepPitch
            self.applyRate()
            self.publishPlayback()
            call.resolve()
        }
    }

    @objc func setEffects(_ call: CAPPluginCall) {
        let params = SrParams(call.options as? [String: Any] ?? [:])
        DispatchQueue.main.async {
            self.vinyl = params.vinyl > 0
            (self.effects.auAudioUnit as? EffectsAudioUnit)?.apply(params)
            call.resolve()
        }
    }

    // Volume propre à l'app : celui de l'iPhone reste aux boutons.
    @objc func setVolume(_ call: CAPPluginCall) {
        let volume = Float(min(max(call.getDouble("volume") ?? 1, 0), 1))
        DispatchQueue.main.async {
            self.engine.mainMixerNode.outputVolume = volume
            call.resolve()
        }
    }

    // MARK: plugins

    private static let pluginOutputLimit = 256

    // La compilation d'un effet prend du temps : elle reste hors du fil principal, comme tout ce qui bâtit la rangée.
    @objc func pluginLoad(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), let encoded = call.getString("data"), let data = Data(base64Encoded: encoded) else {
            return call.reject("effet illisible")
        }
        work.async {
            let raw = data.withUnsafeBytes { bytes in
                sr_plugins_load(id, bytes.bindMemory(to: UInt8.self).baseAddress, UInt32(data.count))
            }
            guard let answer = Self.takeString(raw) else { return call.reject("effet refusé") }
            guard answer.hasPrefix("+") else { return call.reject(String(answer.dropFirst())) }
            call.resolve(["description": String(answer.dropFirst())])
        }
    }

    @objc func pluginUnload(_ call: CAPPluginCall) {
        guard let id = call.getString("id") else { return call.reject("id manquant") }
        work.async {
            sr_plugins_unload(id)
            call.resolve()
        }
    }

    @objc func pluginsActivate(_ call: CAPPluginCall) {
        let ids = (call.getArray("ids") as? [String] ?? []).joined(separator: "\n")
        work.async {
            sr_plugins_activate(ids)
            call.resolve()
        }
    }

    @objc func pluginSet(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), let index = call.getInt("index"), index >= 0, let value = call.getDouble("value") else {
            return call.reject("réglage illisible")
        }
        sr_plugins_set(id, UInt32(index), Float(value))
        call.resolve()
    }

    @objc func pluginClear(_ call: CAPPluginCall) {
        guard let id = call.getString("id") else { return call.reject("id manquant") }
        sr_plugins_clear(id)
        call.resolve()
    }

    @objc func pluginOutputs(_ call: CAPPluginCall) {
        guard let id = call.getString("id") else { return call.reject("id manquant") }
        var values = [Float](repeating: 0, count: Self.pluginOutputLimit)
        let count = sr_plugins_outputs(id, &values, UInt32(values.count))
        call.resolve(["values": values.prefix(Int(count)).map(Double.init)])
    }

    @objc func pluginFailures(_ call: CAPPluginCall) {
        let lines = Self.takeString(sr_plugins_failures())?.split(separator: "\n") ?? []
        call.resolve(["failures": lines.map { line -> [String: String] in
            let parts = line.split(separator: "\t", maxSplits: 1).map(String.init)
            return ["id": parts[0], "reason": parts.count > 1 ? parts[1] : ""]
        }])
    }

    private static func takeString(_ raw: UnsafeMutablePointer<CChar>?) -> String? {
        guard let raw else { return nil }
        defer { sr_string_free(raw) }
        return String(cString: raw)
    }

    @objc func setIsrc(_ call: CAPPluginCall) {
        let id = call.getString("id")
        let code = Self.cleanIsrc(call.getString("isrc"))
        DispatchQueue.main.async {
            if let index = self.upcoming.firstIndex(where: { $0.id == id }) { self.upcoming[index].isrc = code }
            guard self.item?.id == id, self.item?.isrc != code else { return call.resolve() }
            self.item?.isrc = code
            if let item = self.item { self.describe(item) }
            call.resolve()
            self.reportHapticsAvailability()
        }
    }

    @objc func setCrossfade(_ call: CAPPluginCall) {
        let seconds = max(0, min(call.getDouble("seconds") ?? 0, 30))
        DispatchQueue.main.async {
            self.crossfadeSeconds = seconds
            if seconds == 0, !self.mixOn { self.endFade() }
            self.watchFade()
            call.resolve()
        }
    }

    // fade : durée fixe en secondes, 0 pour « auto ».
    @objc func setMix(_ call: CAPPluginCall) {
        let on = call.getBool("on") ?? false
        let seconds = max(0, min(call.getDouble("fade") ?? 0, 30))
        DispatchQueue.main.async {
            self.mixOn = on
            self.mixFixedSeconds = seconds
            self.mixPlan = nil
            if !on, self.crossfadeSeconds == 0 { self.endFade() }
            self.measureTempos()
            self.watchFade()
            call.resolve()
        }
    }

    @objc func mixState(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            var value: [String: Any] = ["on": self.mixOn, "tempos": self.tempos]
            if let plan = self.nextMix() {
                value["next"] = [
                    "to": plan.to,
                    "kind": plan.kind.name,
                    "synced": plan.deckRate != 1,
                    "seconds": plan.seconds,
                    "in": max(0, self.duration - self.position - plan.seconds) / Double(self.rate),
                ]
            }
            call.resolve(value)
        }
    }

    @objc func getState(_ call: CAPPluginCall) {
        DispatchQueue.main.async { call.resolve(self.state) }
    }

    private var sampleRate: Double { file?.processingFormat.sampleRate ?? 48_000 }

    private var currentFrame: AVAudioFramePosition {
        guard let file else { return 0 }
        guard playing, let nodeTime = node.lastRenderTime, let playerTime = node.playerTime(forNodeTime: nodeTime) else { return pausedFrame }
        return min(startFrame + max(0, playerTime.sampleTime), file.length)
    }

    private var position: Double { Double(currentFrame) / sampleRate }
    // Position réellement entendue : la sortie (surtout en Bluetooth) a du retard sur le rendu, et la « Musique tactile » se cale sur ce chiffre.
    private var heardPosition: Double {
        guard playing else { return position }
        let session = AVAudioSession.sharedInstance()
        return max(0, position - (session.outputLatency + session.ioBufferDuration) * Double(rate) * deckRate)
    }
    private var duration: Double { file.map { Double($0.length) / $0.processingFormat.sampleRate } ?? 0 }

    private var state: [String: Any] {
        var value: [String: Any] = ["playing": playing, "position": position, "duration": duration]
        if let item { value["item"] = item.json }
        if fade != nil { value["fading"] = true }
        return value
    }

    private func open(_ next: Item, at seconds: Double, autoplay: Bool, spin: Bool = false) throws {
        guard let url = Self.existingFile(next.id) else { throw NSError(domain: "NativePlayer", code: 1, userInfo: [NSLocalizedDescriptionKey: "titre non préparé"]) }
        let audio = try AVAudioFile(forReading: url)
        remoteMode = false
        remoteItem = nil
        endFade()
        stopNode()
        setDeckRate(1)
        file = audio
        item = next
        if connectedFormat != audio.processingFormat {
            if engine.isRunning { engine.stop() }
            // Toute la chaîne au format du titre : sinon vitesse et hauteur, contournées à 1x, recopient
            // du 48 kHz annoncé en 44,1 kHz et tout joue 8 % trop lent. Le mixeur convertit vers la sortie.
            for unit in [deckMixer, effects, timePitch, varispeed] as [AVAudioNode] { engine.disconnectNodeOutput(unit) }
            engine.connect(deckMixer, to: effects, format: audio.processingFormat)
            engine.connect(effects, to: timePitch, format: audio.processingFormat)
            engine.connect(timePitch, to: varispeed, format: audio.processingFormat)
            engine.connect(varispeed, to: engine.mainMixerNode, format: audio.processingFormat)
            connectedFormat = audio.processingFormat
        }
        connectDeck(active, format: audio.processingFormat)
        pausedFrame = frame(for: seconds)
        setupCommands()
        describe(next)
        if autoplay { resume(spin: spin) } else { publishPlayback(); emitState() }
        measureTempos()
        reportHapticsAvailability()
    }

    // Le mixeur des platines accepte n'importe quelle fréquence en entrée : le titre suivant d'un fondu
    // n'oblige pas à recâbler la chaîne pendant que l'autre joue encore.
    private func connectDeck(_ index: Int, format: AVAudioFormat) {
        guard deckFormats[index] != format else { return }
        for unit in [decks[index], deckSpeeds[index], deckShapers[index]] as [AVAudioNode] { engine.disconnectNodeOutput(unit) }
        engine.connect(decks[index], to: deckSpeeds[index], format: format)
        engine.connect(deckSpeeds[index], to: deckShapers[index], format: format)
        engine.connect(deckShapers[index], to: deckMixer, fromBus: 0, toBus: index, format: format)
        deckFormats[index] = format
    }

    private func frame(for seconds: Double) -> AVAudioFramePosition {
        guard let file else { return 0 }
        return min(max(0, AVAudioFramePosition(seconds * sampleRate)), max(0, file.length - 1))
    }

    private func startEngine() -> Bool {
        if engine.isRunning { return true }
        do {
            try AVAudioSession.sharedInstance().setActive(true)
            try engine.start()
            return true
        } catch {
            notifyListeners("error", data: ["message": "Sortie audio indisponible : \(error.localizedDescription)"])
            return false
        }
    }

    private func schedule(from frame: AVAudioFramePosition) {
        guard let file else { return }
        generation += 1
        let token = generation
        node.stop()
        startFrame = frame
        let count = AVAudioFrameCount(max(0, file.length - frame))
        guard count > 0 else { return finished() }
        node.scheduleSegment(file, startingFrame: frame, frameCount: count, at: nil, completionCallbackType: .dataPlayedBack) { [weak self] _ in
            DispatchQueue.main.async {
                guard let self, self.generation == token, self.playing else { return }
                self.finished()
            }
        }
    }

    // spin : la platine se lance ou freine. Jamais sur une coupure du système (casque débranché, appel).
    private func resume(spin: Bool = false) {
        guard file != nil, !playing else { return }
        cancelBrake()
        guard startEngine() else { return }
        if spin, vinyl { platter?.spin(3, seconds: Self.startSeconds) }
        idleTimer?.invalidate()
        idleTimer = nil
        schedule(from: pausedFrame)
        node.play()
        playing = true
        startTicker()
        watchFade()
        publishPlayback()
        emitState()
    }

    private var platter: EffectsAudioUnit? { effects.auAudioUnit as? EffectsAudioUnit }

    private func halt(spin: Bool = false) {
        guard playing else {
            if braking, !spin { cancelBrake(); keepAliveThenSleep() }
            return
        }
        pausedFrame = currentFrame
        endFade()
        if spin, vinyl, engine.isRunning, let platter {
            // Le freinage relit le son qui continue d'arriver : le titre ne s'arrête vraiment qu'à la fin.
            playing = false
            generation += 1
            stopTimers()
            platter.spin(2, seconds: Self.brakeSeconds)
            braking = true
            brakeTurn += 1
            let turn = brakeTurn
            DispatchQueue.main.asyncAfter(deadline: .now() + Self.brakeSeconds + AVAudioSession.sharedInstance().ioBufferDuration) { [weak self] in
                guard let self, self.braking, self.brakeTurn == turn else { return }
                self.cancelBrake()
                self.keepAliveThenSleep()
            }
        } else {
            stopNode()
            keepAliveThenSleep()
        }
        publishPlayback()
        emitState()
    }

    private func cancelBrake() {
        guard braking else { return }
        braking = false
        node.stop()
        platter?.spin(1, seconds: 0)
    }

    private func keepAliveThenSleep() {
        if engine.isRunning { engine.pause() }
        idleTimer?.invalidate()
        idleTimer = Timer.scheduledTimer(withTimeInterval: Self.releaseSessionSeconds, repeats: false) { [weak self] _ in
            guard let self, !self.playing, !(self.remoteMode && self.remotePlaying) else { return }
            if self.engine.isRunning { self.engine.stop() }
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
    }

    // Lecture sur un autre appareil : le moteur n'a à tourner que si ce son-là joue.
    private func followRemoteEngine() {
        if remotePlaying {
            idleTimer?.invalidate()
            idleTimer = nil
            _ = startEngine()
        } else {
            keepAliveThenSleep()
        }
    }

    @objc func setRemote(_ call: CAPPluginCall) {
        guard let object = call.getObject("item"), let track = Item(object) else { return call.reject("titre manquant") }
        let duration = call.getDouble("duration") ?? 0
        let position = call.getDouble("position") ?? 0
        let isPlaying = call.getBool("playing") ?? false
        let token = call.getString("token")
        let tokenExpiry = call.getDouble("tokenExpiresAt").map { Date(timeIntervalSince1970: $0 / 1000) }
        DispatchQueue.main.async {
            if let token, let tokenExpiry {
                self.remoteToken = token
                self.remoteTokenExpiry = tokenExpiry
            }
            if self.playing { self.halt() }
            let changed = !self.remoteMode || self.remoteItem?.id != track.id
            self.remoteMode = true
            self.remoteItem = track
            self.remoteDuration = duration
            self.remotePosition = position
            self.remotePositionAt = Date()
            self.remotePlaying = isPlaying
            self.followRemoteEngine()
            self.setupCommands()
            if changed { self.describe(track) } else { self.publishPlayback() }
            call.resolve()
        }
    }

    @objc func clearRemote(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard self.remoteMode else { return call.resolve() }
            self.remoteMode = false
            self.remoteDevice = [:]
            self.remoteItem = nil
            self.stopRemotePolling()
            if let local = self.item, self.file != nil {
                self.describe(local)
            } else {
                self.info = [:]
                MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
            }
            self.keepAliveThenSleep()
            call.resolve()
        }
    }

    private func sendRemote(_ action: String, position: Double? = nil) -> MPRemoteCommandHandlerStatus {
        var data: [String: Any] = ["action": action]
        if let position { data["position"] = position }
        if inBackground, commandRemoteNatively(action, position: position) { return .success }
        notifyListeners("remoteCommand", data: data)
        return .success
    }

    // WebView gelée : la commande part directement vers Spotify, l'écran verrouillé change tout de suite.
    private func commandRemoteNatively(_ action: String, position: Double?) -> Bool {
        guard let token = remoteToken, Date() < remoteTokenExpiry else { return false }
        let route: (String, String, [URLQueryItem])
        switch action {
        case "play": route = ("PUT", "/play", [])
        case "pause": route = ("PUT", "/pause", [])
        case "next": route = ("POST", "/next", [])
        case "previous": route = ("POST", "/previous", [])
        case "seek": route = ("PUT", "/seek", [URLQueryItem(name: "position_ms", value: String(Int((position ?? 0) * 1000)))])
        default: return false
        }
        var components = URLComponents(string: "https://api.spotify.com/v1/me/player" + route.1)
        if !route.2.isEmpty { components?.queryItems = route.2 }
        guard let url = components?.url else { return false }
        var request = URLRequest(url: url, timeoutInterval: 10)
        request.httpMethod = route.0
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = Data("{}".utf8)
        remotePosition = action == "seek" ? (position ?? 0) : (action == "next" || action == "previous" ? 0 : remoteNow)
        remotePositionAt = Date()
        if action == "play" { remotePlaying = true }
        if action == "pause" { remotePlaying = false }
        if action == "play" || action == "pause" { followRemoteEngine() }
        publishPlayback()
        URLSession.shared.dataTask(with: request) { [weak self] _, _, _ in
            DispatchQueue.main.async { self?.scheduleRemotePoll(after: 1.2) }
        }.resume()
        return true
    }

    private func stopNode() {
        if playing { pausedFrame = currentFrame }
        playing = false
        generation += 1
        cancelBrake()
        node.stop()
        stopTimers()
    }

    private func stopTimers() {
        ticker?.invalidate()
        ticker = nil
        fadeTimer?.invalidate()
        fadeTimer = nil
    }

    private func seek(to seconds: Double) {
        endFade()
        pausedFrame = frame(for: seconds)
        if playing {
            schedule(from: pausedFrame)
            node.play()
        }
        publishPlayback()
        emitState()
    }

    private func finished() {
        if repeatOne {
            pausedFrame = 0
            schedule(from: 0)
            node.play()
            publishPlayback()
            emitState()
            return
        }
        if advance(forward: true) { return }
        pausedFrame = file?.length ?? 0
        stopNode()
        keepAliveThenSleep()
        publishPlayback()
        emitState()
        notifyListeners("ended", data: state)
    }

    private func remember(_ previous: Item) {
        history.append(previous)
        if history.count > Self.historyLimit { history.removeFirst(history.count - Self.historyLimit) }
    }

    // Enchaînement natif : marche même quand le JS dort, le JS se recale ensuite sur l'événement « advance ».
    private func advance(forward: Bool, spin: Bool = false) -> Bool {
        guard let current = item else { return false }
        if forward {
            guard let next = upcoming.first, Self.existingFile(next.id) != nil else { return false }
            upcoming.removeFirst()
            remember(current)
            return switchTo(next, direction: 1, spin: spin)
        }
        guard let previous = history.last, Self.existingFile(previous.id) != nil else { return false }
        history.removeLast()
        upcoming.insert(current, at: 0)
        return switchTo(previous, direction: -1, spin: spin)
    }

    private func switchTo(_ next: Item, direction: Int, spin: Bool) -> Bool {
        do {
            try open(next, at: 0, autoplay: true, spin: spin)
            notifyListeners("advance", data: ["item": next.json, "direction": direction])
            return true
        } catch {
            notifyListeners("error", data: ["message": error.localizedDescription])
            return false
        }
    }

    // MARK: fondu enchaîné

    private func watchFade() {
        fadeTimer?.invalidate()
        fadeTimer = nil
        guard playing, mixOn || crossfadeSeconds > 0 || fade != nil || deckRate != 1 else { return }
        let timer = Timer(timeInterval: Self.fadeTickSeconds, repeats: true) { [weak self] _ in self?.fadeTick() }
        // Mode commun : un défilement dans la WebView ne doit pas geler le fondu.
        RunLoop.main.add(timer, forMode: .common)
        fadeTimer = timer
    }

    private func fadeTick() {
        if let fade { return stepFade(fade) }
        returnDeckRate()
        guard mixOn || crossfadeSeconds > 0, playing, !repeatOne, !remoteMode, file != nil, let current = item,
              let next = upcoming.first, next.id != unreadableNext, !current.isSpeech, !next.isSpeech else { return }
        let plan = nextMix()
        let length = min(plan?.seconds ?? crossfadeSeconds, duration / 2)
        let remaining = duration - position
        guard remaining <= length, remaining > Self.minimumFadeSeconds, let url = Self.existingFile(next.id) else { return }
        guard let incoming = try? AVAudioFile(forReading: url) else {
            unreadableNext = next.id
            return
        }
        beginFade(from: current, to: next, file: incoming, plan: plan)
    }

    // Style, durée et vitesse du prochain enchaînement du Mix.
    private func nextMix() -> MixPlan? {
        guard mixOn, !remoteMode, !repeatOne, fade == nil, let current = item, let next = upcoming.first,
              !current.isSpeech, !next.isSpeech, file != nil else { return nil }
        if let plan = mixPlan, plan.from == current.id, plan.to == next.id { return plan }
        // Tempos pas encore mesurés : on n'arrête rien trop tôt, sauf si la fin approche.
        let ready = tempos[current.id] != nil && tempos[next.id] != nil
        guard ready || duration - position < 20 else { return nil }
        let from = (tempos[current.id] ?? 0) * deckRate
        let to = tempos[next.id] ?? 0
        var ratio = 1.0
        var close = true
        if from > 0, to > 0 {
            ratio = from / to
            while ratio > 2.0.squareRoot() { ratio /= 2 }
            while ratio < 0.5.squareRoot() { ratio *= 2 }
            close = abs(ratio - 1) <= Self.mixSyncMax
        }
        let kinds: [MixKind] = close ? [.blend, .rise, .sink, .echo] : [.brake, .echo]
        let kind = kinds.filter { $0 != lastMixKind }.randomElement() ?? .blend
        let wanted = mixFixedSeconds > 0 ? mixFixedSeconds : Self.mixAutoSeconds.randomElement() ?? 8
        let plan = MixPlan(
            from: current.id, to: next.id, kind: kind,
            seconds: kind == .brake ? min(wanted, Self.mixBrakeSeconds) : wanted,
            deckRate: close ? ratio : 1, beat: from > 0 ? 60 / from : 0.5
        )
        mixPlan = plan
        return plan
    }

    private func setDeckRate(_ value: Double) {
        deckRate = value
        deckSpeeds[active].rate = Float(value)
    }

    // Le titre entrant, calé sur l'autre, retrouve sa vitesse sans que ça s'entende.
    private func returnDeckRate() {
        guard deckRate != 1 else { return }
        let next = deckRate + deckRateStep
        let done = deckRateStep == 0 || (deckRateStep > 0 ? next >= 1 : next <= 1)
        setDeckRate(done ? 1 : next)
        guard done else { return }
        publishPlayback()
        watchFade()
    }

    private func measureTempos() {
        guard mixOn else { return }
        for track in [item, upcoming.first].compactMap({ $0 }) where !track.isSpeech && tempos[track.id] == nil && !measuring.contains(track.id) {
            measuring.insert(track.id)
            work.async {
                let bpm = Self.tempo(of: track.id)
                DispatchQueue.main.async {
                    self.measuring.remove(track.id)
                    self.tempos[track.id] = bpm
                }
            }
        }
    }

    // Mesuré au milieu du titre, là où le rythme est installé. 0 : pas de pulsation franche.
    private static func tempo(of id: String) -> Double {
        guard let url = existingFile(id), let audio = try? AVAudioFile(forReading: url) else { return 0 }
        let format = audio.processingFormat
        let wanted = AVAudioFramePosition(tempoClipSeconds * format.sampleRate)
        audio.framePosition = max(0, min(audio.length / 3, audio.length - wanted))
        guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(wanted)),
              (try? audio.read(into: buffer, frameCount: AVAudioFrameCount(wanted))) != nil,
              let channels = buffer.floatChannelData, buffer.frameLength > 0 else { return 0 }
        let count = Int(buffer.frameLength)
        let sides = Int(format.channelCount)
        var mono = [Float](repeating: 0, count: count)
        for side in 0..<sides {
            for index in 0..<count { mono[index] += channels[side][index] / Float(sides) }
        }
        return Double(sr_tempo(mono, UInt32(count), Float(format.sampleRate)))
    }

    private func shaper(_ index: Int) -> DeckAudioUnit? { deckShapers[index].auAudioUnit as? DeckAudioUnit }

    private func beginFade(from current: Item, to next: Item, file incoming: AVAudioFile, plan: MixPlan?) {
        guard let outgoing = file else { return }
        upcoming.removeFirst()
        remember(current)
        fade = Fade(deck: active, scheduledFrom: startFrame, beginFrame: currentFrame, endFrame: outgoing.length)
        let kind = plan?.kind ?? .plain
        let beat = plan?.beat ?? 0.5
        // Durée comptée à la sortie de la platine sortante, qui peut encore tourner à une autre vitesse.
        let seconds = Double(outgoing.length - currentFrame) / outgoing.processingFormat.sampleRate / deckRate
        shaper(active)?.cross(.init(leaving: true, kind: kind.rawValue, seconds: seconds, beat: beat))
        active = 1 - active
        connectDeck(active, format: incoming.processingFormat)
        setDeckRate(plan?.deckRate ?? 1)
        deckRateStep = (1 - deckRate) * Self.fadeTickSeconds / Self.mixReturnSeconds
        // Après un arrêt de platine, le titre entrant démarre d'un coup : il attend, il n'est pas joué en sourdine.
        shaper(active)?.cross(kind == .brake ? nil : .init(leaving: false, kind: kind.rawValue, seconds: seconds, beat: beat))
        if plan != nil {
            lastMixKind = kind
            mixPlan = nil
        }
        file = incoming
        item = next
        pausedFrame = 0
        schedule(from: 0)
        if kind == .brake {
            node.play(at: AVAudioTime(hostTime: mach_absolute_time() + AVAudioTime.hostTime(forSeconds: seconds / Double(rate))))
        } else {
            node.play()
        }
        measureTempos()
        describe(next)
        emitState()
        notifyListeners("advance", data: ["item": next.json, "direction": 1, "crossfade": true])
        reportHapticsAvailability()
    }

    private func stepFade(_ fade: Fade) {
        let leaving = decks[fade.deck]
        var progress = 1.0
        if let nodeTime = leaving.lastRenderTime, let playerTime = leaving.playerTime(forNodeTime: nodeTime) {
            let frame = fade.scheduledFrom + playerTime.sampleTime
            progress = Double(frame - fade.beginFrame) / Double(max(1, fade.endFrame - fade.beginFrame))
        }
        // Les courbes sont tenues par les platines (crossing.rs), à l'échantillon près.
        if progress >= 1 { endFade() }
    }

    // Toute action de l'utilisateur pendant un fondu le termine net : le titre sortant s'arrête.
    private func endFade() {
        guard let fade else { return }
        self.fade = nil
        decks[fade.deck].stop()
        deckSpeeds[fade.deck].rate = 1
        for index in deckShapers.indices { shaper(index)?.cross(nil) }
        if crossfadeSeconds == 0 { watchFade() }
    }

    private func applyRate() {
        timePitch.rate = preservePitch ? rate : 1
        timePitch.bypass = !preservePitch || rate == 1
        varispeed.rate = preservePitch ? 1 : rate
        varispeed.bypass = preservePitch || rate == 1
    }

    private func startTicker() {
        ticker?.invalidate()
        ticker = Timer.scheduledTimer(withTimeInterval: Self.tickSeconds, repeats: true) { [weak self] _ in
            guard let self, UIApplication.shared.applicationState == .active else { return }
            self.emitState()
        }
    }

    private func emitState() {
        notifyListeners("state", data: state)
    }

    // MARK: interruptions

    @objc private func interrupted(_ notification: Notification) {
        guard let raw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
        DispatchQueue.main.async {
            if type == .began {
                self.halt()
                return
            }
            let options = (notification.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt).map(AVAudioSession.InterruptionOptions.init) ?? []
            if options.contains(.shouldResume) { self.resume() }
        }
    }

    @objc private func routeChanged(_ notification: Notification) {
        guard let raw = notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt else { return }
        let reason = AVAudioSession.RouteChangeReason(rawValue: raw)
        DispatchQueue.main.async {
            if reason == .oldDeviceUnavailable { self.halt() } else { self.publishPlayback() }
        }
    }

    @objc private func engineReset(_ notification: Notification) {
        DispatchQueue.main.async {
            guard self.playing else { return }
            let frame = self.currentFrame
            self.endFade()
            self.stopNode()
            self.pausedFrame = frame
            self.resume()
        }
    }

    // MARK: écran verrouillé

    private func setupCommands() {
        guard !commandsReady else { return }
        commandsReady = true
        UIApplication.shared.beginReceivingRemoteControlEvents()
        let center = MPRemoteCommandCenter.shared()
        center.playCommand.addTarget { [weak self] _ in self?.perform("play") ?? .commandFailed }
        center.pauseCommand.addTarget { [weak self] _ in self?.perform("pause") ?? .commandFailed }
        center.togglePlayPauseCommand.addTarget { [weak self] _ in self?.perform("toggle") ?? .commandFailed }
        center.nextTrackCommand.addTarget { [weak self] _ in self?.perform("next") ?? .commandFailed }
        center.previousTrackCommand.addTarget { [weak self] _ in self?.perform("previous") ?? .commandFailed }
        center.changePlaybackPositionCommand.addTarget { [weak self] event in
            guard let self, let event = event as? MPChangePlaybackPositionCommandEvent else { return .commandFailed }
            return self.perform("seek", position: event.positionTime)
        }
        for command in [center.playCommand, center.pauseCommand, center.togglePlayPauseCommand, center.nextTrackCommand, center.previousTrackCommand, center.changePlaybackPositionCommand] {
            command.isEnabled = true
        }
    }

    // Commandes de l'écran verrouillé et de la montre : même chemin, local ou autre appareil.
    @discardableResult
    func perform(_ action: String, position: Double? = nil) -> MPRemoteCommandHandlerStatus {
        if remoteMode {
            switch action {
            case "toggle": return sendRemote(remotePlaying ? "pause" : "play")
            case "seek": return sendRemote("seek", position: position)
            default: return sendRemote(action)
            }
        }
        switch action {
        case "play": resume(spin: true)
        case "pause": halt(spin: true)
        case "toggle": if playing { halt(spin: true) } else { resume(spin: true) }
        case "next": if !advance(forward: true, spin: true) { notifyListeners("command", data: ["action": "next"]) }
        case "previous":
            if self.position > 3 { seek(to: 0) }
            else if !advance(forward: false, spin: true) { notifyListeners("command", data: ["action": "previous"]) }
        case "seek": seek(to: position ?? 0)
        default: return .commandFailed
        }
        return .success
    }

    // Titre joué ici à envoyer vers un appareil Spotify quand la page est gelée (commande de la montre).
    func localHandoff() -> (uris: [String], position: Double)? {
        guard !remoteMode, let item else { return nil }
        let keys = [item.key] + upcoming.prefix(Self.handoffMax).map(\.key)
        return (keys.map { "spotify:track:\($0)" }, heardPosition)
    }

    func adoptRemote(token: String, expiry: Date) {
        guard !remoteMode, let item else { return }
        let position = heardPosition
        let length = duration
        if playing { halt() }
        var object = JSObject()
        object["id"] = item.key
        object["title"] = item.title
        object["artist"] = item.artist
        object["album"] = item.album
        if let artwork = item.artwork { object["artwork"] = artwork }
        guard let track = Item(object) else { return }
        remoteToken = token
        remoteTokenExpiry = expiry
        remoteMode = true
        remoteItem = track
        remoteDuration = length
        remotePosition = position
        remotePositionAt = Date()
        remotePlaying = true
        idleTimer?.invalidate()
        idleTimer = nil
        _ = startEngine()
        setupCommands()
        describe(track)
        if inBackground { scheduleRemotePoll(after: 3) }
    }

    private static let handoffMax = 40

    func watchSnapshot() -> [String: Any] {
        let current = remoteMode ? remoteItem : item
        var state: [String: Any] = [
            "remote": remoteMode,
            "playing": remoteMode ? remotePlaying : playing,
            "position": remoteMode ? remoteNow : heardPosition,
            "duration": remoteMode ? remoteDuration : duration,
            "rate": remoteMode ? 1.0 : Double(rate),
            "at": Date().timeIntervalSince1970,
        ]
        if remoteMode { state.merge(remoteDevice) { _, native in native } }
        if let current {
            state["id"] = current.id
            state["title"] = current.title
            state["artist"] = current.artist
        }
        return state
    }

    private func describe(_ track: Item) {
        var next: [String: Any] = [
            MPMediaItemPropertyTitle: track.title,
            MPMediaItemPropertyArtist: track.artist,
            MPMediaItemPropertyAlbumTitle: track.album,
            MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.audio.rawValue,
            MPMediaItemPropertyPlaybackDuration: remoteMode ? remoteDuration : duration
        ]
        if #available(iOS 18.0, *), let isrc = track.isrc { next[MPNowPlayingInfoPropertyInternationalStandardRecordingCode] = isrc }
        if track.artwork == artworkUrl, let artwork = info[MPMediaItemPropertyArtwork] { next[MPMediaItemPropertyArtwork] = artwork }
        info = next
        publishPlayback()
        if track.artwork != artworkUrl {
            artworkUrl = track.artwork
            artworkImage = nil
            loadArtwork(track.artwork)
        }
    }

    private func publishPlayback() {
        guard !info.isEmpty else { return }
        let isPlaying = remoteMode ? remotePlaying : playing
        info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = remoteMode ? remoteNow : heardPosition
        // Le moteur reste allumé en pause pour garder l'écran verrouillé : sans ISRC, la « Musique tactile » s'arrête avec le son.
        if #available(iOS 18.0, *), !remoteMode {
            if isPlaying, let isrc = item?.isrc { info[MPNowPlayingInfoPropertyInternationalStandardRecordingCode] = isrc }
            else { info.removeValue(forKey: MPNowPlayingInfoPropertyInternationalStandardRecordingCode) }
        }
        info[MPNowPlayingInfoPropertyPlaybackRate] = isPlaying ? (remoteMode ? 1.0 : Double(rate) * deckRate) : 0.0
        info[MPNowPlayingInfoPropertyDefaultPlaybackRate] = 1.0
        if remoteMode { info[MPMediaItemPropertyPlaybackDuration] = remoteDuration }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
        MPNowPlayingInfoCenter.default().playbackState = isPlaying ? .playing : .paused
        onPublish?()
    }

    private func loadArtwork(_ url: String?) {
        guard let url, let address = URL(string: url), address.scheme == "https" else { return }
        URLSession.shared.dataTask(with: address) { [weak self] data, _, error in
            guard let self, let data, let image = UIImage(data: data) else {
                if let error { print("Pochette indisponible : \(error.localizedDescription)") }
                return
            }
            DispatchQueue.main.async {
                guard self.artworkUrl == url, !self.info.isEmpty else { return }
                self.artworkImage = image
                self.info[MPMediaItemPropertyArtwork] = MPMediaItemArtwork(boundsSize: image.size) { _ in image }
                self.publishPlayback()
            }
        }.resume()
    }

    // MARK: Musique tactile

    private static var hapticsActive: Bool {
        if #available(iOS 18.0, *) { return MAMusicHapticsManager.shared.isActive }
        return false
    }

    @objc private func hapticsChanged(_ notification: Notification) {
        notifyListeners("hapticsStatus", data: ["supported": true, "active": Self.hapticsActive])
    }

    @objc func hapticsStatus(_ call: CAPPluginCall) {
        if #available(iOS 18.0, *) { call.resolve(["supported": true, "active": Self.hapticsActive]) }
        else { call.resolve(["supported": false, "active": false]) }
    }

    private func reportHapticsAvailability() {
        guard let code = item?.isrc, #available(iOS 18.0, *) else {
            notifyListeners("hapticsTrackAvailable", data: ["available": false])
            return
        }
        Task {
            let available = await MAMusicHapticsManager.shared.isHapticTrackAvailable(forMediaMatching: code)
            DispatchQueue.main.async {
                guard self.item?.isrc == code else { return }
                self.notifyListeners("hapticsTrackAvailable", data: ["available": available, "isrc": code])
            }
        }
    }

    @objc private func wentBackground() {
        DispatchQueue.main.async {
            self.inBackground = true
            if self.remoteMode { self.scheduleRemotePoll(after: 2) }
        }
    }

    @objc private func cameForeground() {
        DispatchQueue.main.async {
            self.inBackground = false
            self.stopRemotePolling()
        }
    }

    private func stopRemotePolling() {
        remotePollTimer?.invalidate()
        remotePollTimer = nil
    }

    // Relit juste après la fin prévue du titre, sinon à intervalle large : Spotify limite vite les appels.
    private func nextRemotePollDelay() -> TimeInterval {
        guard remotePlaying else { return Self.remotePollPausedSeconds }
        let left = remoteDuration - remoteNow
        return max(2, min(Self.remotePollSeconds, left + 1.5))
    }

    private func scheduleRemotePoll(after delay: TimeInterval) {
        stopRemotePolling()
        guard remoteMode, inBackground, remoteToken != nil, Date() < remoteTokenExpiry else { return }
        remotePollTimer = Timer.scheduledTimer(withTimeInterval: delay, repeats: false) { [weak self] _ in self?.pollRemote() }
    }

    private func pollRemote() {
        guard inBackground else { return }
        refreshRemote { [weak self] retryAfter in
            guard let self else { return }
            self.scheduleRemotePoll(after: retryAfter ?? self.nextRemotePollDelay())
        }
    }

    private var lastRemoteFetch = Date.distantPast
    private var remoteBlockedUntil = Date.distantPast

    // App suspendue, les minuteurs ne tournent plus : la montre la réveille et fait relire l'état ici.
    func refreshRemote(minInterval: TimeInterval = 3, done: @escaping (TimeInterval?) -> Void) {
        let now = Date()
        guard remoteMode, let token = remoteToken, now < remoteTokenExpiry, now >= remoteBlockedUntil,
              now.timeIntervalSince(lastRemoteFetch) >= minInterval,
              let url = URL(string: "https://api.spotify.com/v1/me/player") else { return done(nil) }
        lastRemoteFetch = now
        var request = URLRequest(url: url, timeoutInterval: 10)
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        URLSession.shared.dataTask(with: request) { [weak self] data, response, _ in
            DispatchQueue.main.async {
                guard let self, self.remoteMode else { return done(nil) }
                let status = (response as? HTTPURLResponse)?.statusCode ?? 0
                if status == 429 {
                    let wait = max(Double((response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Retry-After") ?? "") ?? 30, 5)
                    self.remoteBlockedUntil = Date().addingTimeInterval(wait)
                    return done(wait)
                }
                if status == 200, let data, let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                    self.applyRemote(json)
                }
                done(nil)
            }
        }.resume()
    }

    private func applyRemote(_ json: [String: Any]) {
        guard let track = json["item"] as? [String: Any], let id = track["id"] as? String else { return }
        let artists = (track["artists"] as? [[String: Any]] ?? []).compactMap { $0["name"] as? String }
        let album = track["album"] as? [String: Any]
        let images = album?["images"] as? [[String: Any]] ?? []
        var object = JSObject()
        object["id"] = id
        object["title"] = track["name"] as? String ?? ""
        object["artist"] = artists.joined(separator: ", ")
        object["album"] = album?["name"] as? String ?? ""
        if let artwork = images.first?["url"] as? String { object["artwork"] = artwork }
        guard let item = Item(object) else { return }
        let changed = remoteItem?.id != item.id
        remoteItem = item
        remoteDuration = (track["duration_ms"] as? Double ?? 0) / 1000
        remotePosition = (json["progress_ms"] as? Double ?? 0) / 1000
        remotePositionAt = Date()
        remotePlaying = json["is_playing"] as? Bool ?? false
        followRemoteEngine()
        if let device = json["device"] as? [String: Any] {
            var next: [String: Any] = ["device": device["name"] as? String ?? "Appareil"]
            let volume = device["volume_percent"] as? Double
            next["canVolume"] = volume != nil && (device["supports_volume"] as? Bool ?? true)
            if let volume { next["volume"] = volume / 100 }
            remoteDevice = next
        }
        if changed { describe(item) } else { publishPlayback() }
    }
}

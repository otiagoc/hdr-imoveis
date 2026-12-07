import AVFoundation
import CoreMotion
import Photos
import UIKit

final class Camera: NSObject, ObservableObject {
    enum Phase: Equatable { case idle, shooting(Int), processing }

    let session = AVCaptureSession()
    private let output = AVCapturePhotoOutput()
    private var device: AVCaptureDevice?
    private let queue = DispatchQueue(label: "camera.session")
    private let motion = CMMotionManager()
    private var delegates: [PhotoDelegate] = []

    @Published var phase: Phase = .idle
    @Published var lastImage: UIImage?
    @Published var tilt: Double = 0
    @Published var message: String?

    weak var previewLayer: AVCaptureVideoPreviewLayer?

    func start() {
        AVCaptureDevice.requestAccess(for: .video) { ok in
            guard ok else { self.say("Sem acesso à câmara. Ativa nas Definições."); return }
            self.queue.async {
                self.configure()
                self.session.startRunning()
            }
        }
        PHPhotoLibrary.requestAuthorization(for: .addOnly) { _ in }
        if motion.isDeviceMotionAvailable {
            motion.deviceMotionUpdateInterval = 1 / 30
            motion.startDeviceMotionUpdates(to: .main) { [weak self] m, _ in
                guard let g = m?.gravity, hypot(g.x, g.y) > 0.4 else { return }
                let deg = atan2(g.x, g.y) * 180 / .pi
                let err = (deg.truncatingRemainder(dividingBy: 90) + 135).truncatingRemainder(dividingBy: 90) - 45
                self?.tilt = err
            }
        }
    }

    private func configure() {
        guard session.inputs.isEmpty else { return }
        guard let dev = AVCaptureDevice.default(.builtInUltraWideCamera, for: .video, position: .back)
            ?? AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back) else {
            say("Câmara não encontrada."); return
        }
        device = dev
        session.beginConfiguration()
        session.sessionPreset = .photo
        if let input = try? AVCaptureDeviceInput(device: dev), session.canAddInput(input) { session.addInput(input) }
        if session.canAddOutput(output) { session.addOutput(output) }
        output.maxPhotoQualityPrioritization = .speed
        if let dim = dev.activeFormat.supportedMaxPhotoDimensions.max(by: { $0.width < $1.width }) {
            output.maxPhotoDimensions = dim
        }
        session.commitConfiguration()
    }

    private func say(_ text: String) {
        DispatchQueue.main.async {
            self.message = text
            DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) { if self.message == text { self.message = nil } }
        }
    }

    /// Toque no ecrã: mede a luz (e foca, se a lente permitir) nesse ponto.
    func focus(at layerPoint: CGPoint) {
        guard let layer = previewLayer, let dev = device, phase == .idle else { return }
        let p = layer.captureDevicePointConverted(fromLayerPoint: layerPoint)
        queue.async {
            guard (try? dev.lockForConfiguration()) != nil else { return }
            if dev.isFocusPointOfInterestSupported && dev.isFocusModeSupported(.autoFocus) {
                dev.focusPointOfInterest = p; dev.focusMode = .autoFocus
            }
            if dev.isExposurePointOfInterestSupported {
                dev.exposurePointOfInterest = p; dev.exposureMode = .continuousAutoExposure
            }
            dev.unlockForConfiguration()
        }
    }

    func shoot(landscapeLeft: Bool) {
        guard phase == .idle, let dev = device else { return }
        phase = .shooting(0)
        let angle: CGFloat = landscapeLeft ? 180 : 0
        queue.async { self.bracket(dev, angle: angle) }
    }

    private func bracket(_ dev: AVCaptureDevice, angle: CGFloat) {
        let fmt = dev.activeFormat
        let d0 = dev.exposureDuration.seconds, iso0 = Double(dev.iso)
        let minD = fmt.minExposureDuration.seconds, maxD = min(fmt.maxExposureDuration.seconds, 0.25)
        let sem = DispatchSemaphore(value: 0)
        var datas: [Data] = []

        if (try? dev.lockForConfiguration()) != nil {
            if dev.isWhiteBalanceModeSupported(.locked) { dev.whiteBalanceMode = .locked }
            if dev.isFocusModeSupported(.locked) { dev.focusMode = .locked }
            dev.unlockForConfiguration()
        }

        for (i, ev) in [-2.0, -1, 0, 1, 2].enumerated() {
            DispatchQueue.main.async { self.phase = .shooting(i + 1) }
            let target = d0 * iso0 * pow(2, ev)
            var dur = target / iso0, iso = iso0
            if dur > maxD { dur = maxD; iso = target / dur }
            if dur < minD { dur = minD; iso = target / dur }
            iso = min(Double(fmt.maxISO), max(Double(fmt.minISO), iso))

            if (try? dev.lockForConfiguration()) != nil {
                dev.setExposureModeCustom(duration: CMTime(seconds: dur, preferredTimescale: 1_000_000_000),
                                          iso: Float(iso)) { _ in sem.signal() }
                dev.unlockForConfiguration()
                sem.wait()
            }

            let settings = AVCapturePhotoSettings()
            settings.photoQualityPrioritization = .speed
            settings.maxPhotoDimensions = output.maxPhotoDimensions
            if let conn = output.connection(with: .video), conn.isVideoRotationAngleSupported(angle) {
                conn.videoRotationAngle = angle
            }
            let del = PhotoDelegate { data in
                if let data { datas.append(data) }
                sem.signal()
            }
            delegates.append(del)
            output.capturePhoto(with: settings, delegate: del)
            sem.wait()
        }
        delegates.removeAll()

        if (try? dev.lockForConfiguration()) != nil {
            dev.exposureMode = .continuousAutoExposure
            if dev.isWhiteBalanceModeSupported(.continuousAutoWhiteBalance) { dev.whiteBalanceMode = .continuousAutoWhiteBalance }
            if dev.isFocusModeSupported(.continuousAutoFocus) { dev.focusMode = .continuousAutoFocus }
            dev.unlockForConfiguration()
        }

        DispatchQueue.main.async { self.phase = .processing }
        DispatchQueue.global(qos: .userInitiated).async {
            let result = Merger.merge(datas, maxSide: 3264)
            guard let cg = result else {
                DispatchQueue.main.async { self.phase = .idle }
                self.say("Não foi possível juntar as fotos.")
                return
            }
            let image = UIImage(cgImage: cg)
            if let jpg = image.jpegData(compressionQuality: 0.93) {
                PHPhotoLibrary.shared().performChanges({
                    PHAssetCreationRequest.forAsset().addResource(with: .photo, data: jpg, options: nil)
                }) { ok, _ in self.say(ok ? "Guardada nas Fotos" : "Não consegui guardar nas Fotos") }
            }
            DispatchQueue.main.async {
                self.lastImage = image
                self.phase = .idle
            }
        }
    }
}

final class PhotoDelegate: NSObject, AVCapturePhotoCaptureDelegate {
    let done: (Data?) -> Void
    init(done: @escaping (Data?) -> Void) { self.done = done }
    func photoOutput(_ output: AVCapturePhotoOutput, didFinishProcessingPhoto photo: AVCapturePhoto, error: Error?) {
        done(photo.fileDataRepresentation())
    }
}

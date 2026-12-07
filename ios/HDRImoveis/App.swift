import AVFoundation
import SwiftUI

@main
struct HDRImoveisApp: App {
    var body: some Scene {
        WindowGroup { ContentView().preferredColorScheme(.dark) }
    }
}

struct ContentView: View {
    @StateObject private var cam = Camera()
    @State private var focusAt: CGPoint?
    @State private var focusID = 0
    @State private var showViewer = false

    private let accent = Color(red: 1, green: 0.8, blue: 0.2)

    var body: some View {
        HStack(spacing: 0) {
            ZStack {
                Color.black
                ZStack {
                    PreviewView(camera: cam)
                    Grid().stroke(.white.opacity(0.22), lineWidth: 0.5).allowsHitTesting(false)
                    level.allowsHitTesting(false)
                    if let p = focusAt {
                        RoundedRectangle(cornerRadius: 3)
                            .stroke(accent, lineWidth: 1.5)
                            .frame(width: 72, height: 72)
                            .position(p)
                            .id(focusID)
                            .transition(.scale(scale: 1.3).combined(with: .opacity))
                            .allowsHitTesting(false)
                    }
                    if case .processing = cam.phase {
                        Color.black.opacity(0.55)
                        VStack(spacing: 12) {
                            ProgressView().tint(.white).scaleEffect(1.3)
                            Text("A criar foto HDR…").font(.system(size: 15, weight: .medium))
                        }
                    }
                }
                .aspectRatio(4 / 3, contentMode: .fit)
                .contentShape(Rectangle())
                .onTapGesture(coordinateSpace: .local) { p in tap(p) }

                VStack {
                    if let text = pillText {
                        Text(text)
                            .font(.system(size: 14, weight: .semibold))
                            .padding(.horizontal, 14).padding(.vertical, 7)
                            .background(.ultraThinMaterial, in: Capsule())
                            .padding(.top, 14)
                            .transition(.opacity)
                    }
                    Spacer()
                }
            }
            controls
        }
        .background(Color.black)
        .ignoresSafeArea()
        .statusBarHidden()
        .persistentSystemOverlays(.hidden)
        .onAppear { cam.start() }
        .fullScreenCover(isPresented: $showViewer) { Viewer(image: cam.lastImage) }
        .animation(.easeOut(duration: 0.2), value: pillText)
    }

    private var pillText: String? {
        switch cam.phase {
        case .shooting(let n): return "Não mexer · \(n)/5"
        case .processing: return nil
        case .idle: return cam.message
        }
    }

    private var level: some View {
        let ok = abs(cam.tilt) < 0.8
        return Capsule()
            .fill(ok ? accent : .white.opacity(0.7))
            .frame(width: 110, height: 2)
            .rotationEffect(.degrees(cam.tilt))
            .animation(.linear(duration: 0.08), value: cam.tilt)
    }

    private var controls: some View {
        VStack {
            Spacer()
            Button { shoot() } label: {
                ZStack {
                    Circle().stroke(.white, lineWidth: 4).frame(width: 76, height: 76)
                    Circle().fill(cam.phase == .idle ? .white : .white.opacity(0.3)).frame(width: 62, height: 62)
                    if case .shooting = cam.phase { ProgressView().tint(.black) }
                }
            }
            .disabled(cam.phase != .idle)
            Spacer()
            Button { if cam.lastImage != nil { showViewer = true } } label: {
                Group {
                    if let img = cam.lastImage {
                        Image(uiImage: img).resizable().scaledToFill()
                    } else {
                        Color.white.opacity(0.08)
                    }
                }
                .frame(width: 52, height: 52)
                .clipShape(RoundedRectangle(cornerRadius: 8))
                .overlay(RoundedRectangle(cornerRadius: 8).stroke(.white.opacity(0.25), lineWidth: 1))
            }
            .padding(.bottom, 24)
        }
        .frame(width: 120)
        .padding(.horizontal, 12)
    }

    private func tap(_ p: CGPoint) {
        cam.focus(at: p)
        focusID += 1
        withAnimation(.spring(duration: 0.3)) { focusAt = p }
        let id = focusID
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
            if id == focusID { withAnimation(.easeOut(duration: 0.3)) { focusAt = nil } }
        }
    }

    private func shoot() {
        let o = UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.interfaceOrientation }.first
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        cam.shoot(landscapeLeft: o == .landscapeLeft)
    }
}

struct Grid: Shape {
    func path(in r: CGRect) -> Path {
        var p = Path()
        for i in 1...2 {
            let x = r.width * CGFloat(i) / 3, y = r.height * CGFloat(i) / 3
            p.move(to: CGPoint(x: x, y: 0)); p.addLine(to: CGPoint(x: x, y: r.height))
            p.move(to: CGPoint(x: 0, y: y)); p.addLine(to: CGPoint(x: r.width, y: y))
        }
        return p
    }
}

struct PreviewView: UIViewRepresentable {
    let camera: Camera
    func makeUIView(context: Context) -> PreviewUIView {
        let v = PreviewUIView()
        v.layer2.session = camera.session
        v.layer2.videoGravity = .resizeAspectFill
        camera.previewLayer = v.layer2
        return v
    }
    func updateUIView(_ uiView: PreviewUIView, context: Context) {}
}

final class PreviewUIView: UIView {
    override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
    var layer2: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer }
    override func layoutSubviews() {
        super.layoutSubviews()
        let o = window?.windowScene?.interfaceOrientation
        let angle: CGFloat = o == .landscapeLeft ? 180 : 0
        if let c = layer2.connection, c.isVideoRotationAngleSupported(angle) { c.videoRotationAngle = angle }
    }
}

struct Viewer: View {
    let image: UIImage?
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        ZStack(alignment: .topTrailing) {
            Color.black.ignoresSafeArea()
            if let image {
                Image(uiImage: image).resizable().scaledToFit().ignoresSafeArea()
            }
            HStack(spacing: 12) {
                if let image {
                    ShareLink(item: Image(uiImage: image), preview: SharePreview("Foto HDR", image: Image(uiImage: image))) {
                        Image(systemName: "square.and.arrow.up")
                    }
                }
                Button { dismiss() } label: { Image(systemName: "xmark") }
            }
            .font(.system(size: 17, weight: .semibold))
            .foregroundStyle(.white)
            .padding(12)
            .background(.ultraThinMaterial, in: Capsule())
            .padding(20)
        }
        .statusBarHidden()
    }
}

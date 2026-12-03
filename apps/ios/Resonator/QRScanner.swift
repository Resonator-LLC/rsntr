// Scans the pairing QR code of the person's other device with the
// camera (AVFoundation, which every supported iPhone and iPad has). It
// gives back the `resonator:pair/...` link, which is never logged.

import AVFoundation
import SwiftUI
import UIKit

/// The scanner as a sheet: the camera, a hint and Cancel. `onDone` gets
/// the pairing link, or nil when the person cancels.
struct QRScannerSheet: View {
    let onDone: (String?) -> Void
    @State private var unavailable = false

    init(onDone: @escaping (String?) -> Void) {
        self.onDone = onDone
    }

    var body: some View {
        NavigationStack {
            ZStack {
                Color.black.ignoresSafeArea()
                if unavailable {
                    Text("The camera cannot be used. Allow it for Resonator in Settings, or type the pairing code instead.")
                        .multilineTextAlignment(.center)
                        .foregroundStyle(.white)
                        .padding(32)
                } else {
                    QRScannerView(onLink: { onDone($0) }, onUnavailable: { unavailable = true })
                        .ignoresSafeArea(.container, edges: .bottom)
                    VStack {
                        Spacer()
                        Text("Point the camera at the QR code your other device shows.")
                            .multilineTextAlignment(.center)
                            .foregroundStyle(.white)
                            .padding(16)
                            .frame(maxWidth: .infinity)
                            .background(Color.black.opacity(0.6))
                    }
                }
            }
            .navigationTitle("Scan the QR code")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { onDone(nil) }
                }
            }
        }
    }
}

private struct QRScannerView: UIViewControllerRepresentable {
    let onLink: (String) -> Void
    let onUnavailable: () -> Void

    func makeUIViewController(context: Context) -> QRScannerController {
        let controller = QRScannerController()
        controller.onLink = onLink
        controller.onUnavailable = onUnavailable
        return controller
    }

    func updateUIViewController(_ controller: QRScannerController, context: Context) {}
}

final class QRScannerController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    var onLink: ((String) -> Void)?
    var onUnavailable: (() -> Void)?

    private static let linkMax = 4096
    private let session = AVCaptureSession()
    /// Starting and stopping the camera blocks; it happens here.
    private let sessionQueue = DispatchQueue(label: "am.resonator.client.scan")
    private var preview: AVCaptureVideoPreviewLayer?
    private var configured = false
    private var visible = false
    private var found = false

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            configure()
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .video) { granted in
                Task { @MainActor in
                    if granted {
                        self.configure()
                        if self.visible { self.start() }
                    } else {
                        self.onUnavailable?()
                    }
                }
            }
        default:
            unavailable()
        }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        preview?.frame = view.bounds
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        visible = true
        start()
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        visible = false
        stop()
    }

    /// Not while the view is being built: the sheet changes its state.
    private func unavailable() {
        Task { @MainActor in self.onUnavailable?() }
    }

    /// The back camera into a preview, and its QR codes to this object.
    private func configure() {
        guard !configured else { return }
        guard let device = AVCaptureDevice.default(for: .video),
            let input = try? AVCaptureDeviceInput(device: device), session.canAddInput(input)
        else {
            // No camera (the simulator), or it is in use.
            unavailable()
            return
        }
        session.addInput(input)
        let output = AVCaptureMetadataOutput()
        guard session.canAddOutput(output) else {
            unavailable()
            return
        }
        session.addOutput(output)
        output.setMetadataObjectsDelegate(self, queue: .main)
        guard output.availableMetadataObjectTypes.contains(.qr) else {
            unavailable()
            return
        }
        output.metadataObjectTypes = [.qr]
        let layer = AVCaptureVideoPreviewLayer(session: session)
        layer.videoGravity = .resizeAspectFill
        layer.frame = view.bounds
        view.layer.addSublayer(layer)
        preview = layer
        configured = true
    }

    private func start() {
        guard configured, !found else { return }
        let session = self.session
        sessionQueue.async {
            if !session.isRunning { session.startRunning() }
        }
    }

    private func stop() {
        let session = self.session
        sessionQueue.async {
            if session.isRunning { session.stopRunning() }
        }
    }

    func metadataOutput(
        _ output: AVCaptureMetadataOutput, didOutput metadataObjects: [AVMetadataObject],
        from connection: AVCaptureConnection
    ) {
        guard !found else { return }
        for object in metadataObjects {
            guard let code = object as? AVMetadataMachineReadableCodeObject, code.type == .qr,
                let text = code.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
                text.hasPrefix("resonator:pair/"), text.count <= Self.linkMax
            else { continue }
            found = true
            stop()
            onLink?(text)
            return
        }
    }
}

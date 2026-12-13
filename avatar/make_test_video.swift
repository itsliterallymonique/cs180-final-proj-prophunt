// make_test_video.swift: renders a stand-in "person" turning in place in front of a static,
// textured room, the same footage as capture style A in scan.swift, so the pipeline can be
// tested without a real video. A static textured background is the hard case: without masking,
// photogrammetry locks onto the room instead of the person.
//
// Run: swift make_test_video.swift <out.mov>

import AVFoundation
import SceneKit

let outURL = URL(fileURLWithPath: CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "turntable.mov")
let (W, H, frames) = (1920, 1080, 150)

// Deterministic, feature-rich texture (photogrammetry needs detail to match across frames).
func texture(seed: UInt64, size: Int = 1024, blobs: Int = 2500) -> CGImage {
    var s = seed
    func rnd() -> CGFloat { s = s &* 6364136223846793005 &+ 1442695040888963407; return CGFloat(s >> 33) / CGFloat(1 << 31) }
    let ctx = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0,
                        space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    ctx.setFillColor(CGColor(red: rnd(), green: rnd(), blue: rnd(), alpha: 1))
    ctx.fill(CGRect(x: 0, y: 0, width: size, height: size))
    for _ in 0..<blobs {
        ctx.setFillColor(CGColor(red: rnd(), green: rnd(), blue: rnd(), alpha: 1))
        let r = 4 + rnd() * 28
        ctx.fillEllipse(in: CGRect(x: rnd() * CGFloat(size), y: rnd() * CGFloat(size), width: r, height: r))
    }
    return ctx.makeImage()!
}

let scene = SCNScene()
let person = SCNNode()
scene.rootNode.addChildNode(person)
let skin = SCNMaterial()
skin.diffuse.contents = texture(seed: 1)
func part(_ g: SCNGeometry, _ pos: SCNVector3, tiltZ: CGFloat = 0) {
    g.materials = [skin]
    let n = SCNNode(geometry: g)
    n.position = pos
    n.eulerAngles.z = tiltZ
    person.addChildNode(n)
}
part(SCNCapsule(capRadius: 0.2, height: 0.75), SCNVector3(0, 1.2, 0))                     // torso
part(SCNSphere(radius: 0.13), SCNVector3(0, 1.72, 0))                                     // head
part(SCNCapsule(capRadius: 0.06, height: 0.65), SCNVector3(-0.36, 1.25, 0), tiltZ: -0.6)  // arms (A-pose)
part(SCNCapsule(capRadius: 0.06, height: 0.65), SCNVector3(0.36, 1.25, 0), tiltZ: 0.6)
part(SCNCapsule(capRadius: 0.08, height: 0.85), SCNVector3(-0.1, 0.43, 0))                // legs
part(SCNCapsule(capRadius: 0.08, height: 0.85), SCNVector3(0.1, 0.43, 0))

let room = SCNMaterial()
room.diffuse.contents = texture(seed: 2, blobs: 600)
let floor = SCNNode(geometry: SCNPlane(width: 8, height: 8))
floor.geometry?.materials = [room]
floor.eulerAngles.x = -.pi / 2
let wall = SCNNode(geometry: SCNPlane(width: 8, height: 4))
wall.geometry?.materials = [room]
wall.position = SCNVector3(0, 2, -2.5)
scene.rootNode.addChildNode(floor)
scene.rootNode.addChildNode(wall)

let camera = SCNNode()
camera.camera = SCNCamera()
camera.camera?.fieldOfView = 45
camera.position = SCNVector3(0, 1.0, 3.2)
camera.look(at: SCNVector3(0, 0.95, 0))
scene.rootNode.addChildNode(camera)
let ambient = SCNNode()
ambient.light = SCNLight()
ambient.light?.type = .ambient
ambient.light?.intensity = 700
let key = SCNNode()
key.light = SCNLight()
key.light?.type = .directional
key.light?.intensity = 500
key.eulerAngles = SCNVector3(-0.6, 0.4, 0)
scene.rootNode.addChildNode(ambient)
scene.rootNode.addChildNode(key)

let renderer = SCNRenderer(device: MTLCreateSystemDefaultDevice(), options: nil)
renderer.scene = scene
renderer.pointOfView = camera

try? FileManager.default.removeItem(at: outURL)
let writer = try AVAssetWriter(outputURL: outURL, fileType: .mov)
let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
    AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: W, AVVideoHeightKey: H,
    AVVideoCompressionPropertiesKey: [AVVideoAverageBitRateKey: 20_000_000],
])
let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
    kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA, kCVPixelBufferWidthKey as String: W,
    kCVPixelBufferHeightKey as String: H,
])
writer.add(input)
writer.startWriting()
writer.startSession(atSourceTime: .zero)

for i in 0..<frames {
    person.eulerAngles.y = CGFloat(i) / CGFloat(frames) * 2 * .pi // one full turn
    let img = renderer.snapshot(atTime: 0, with: CGSize(width: W, height: H), antialiasingMode: .multisampling4X)
    var pb: CVPixelBuffer?
    CVPixelBufferPoolCreatePixelBuffer(nil, adaptor.pixelBufferPool!, &pb)
    CVPixelBufferLockBaseAddress(pb!, [])
    let ctx = CGContext(data: CVPixelBufferGetBaseAddress(pb!), width: W, height: H, bitsPerComponent: 8,
                        bytesPerRow: CVPixelBufferGetBytesPerRow(pb!), space: CGColorSpaceCreateDeviceRGB(),
                        bitmapInfo: CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)!
    ctx.draw(img.cgImage(forProposedRect: nil, context: nil, hints: nil)!, in: CGRect(x: 0, y: 0, width: W, height: H))
    CVPixelBufferUnlockBaseAddress(pb!, [])
    while !input.isReadyForMoreMediaData { usleep(1000) }
    adaptor.append(pb!, withPresentationTime: CMTime(value: CMTimeValue(i), timescale: 30))
}
input.markAsFinished()
let done = DispatchSemaphore(value: 0)
writer.finishWriting { done.signal() }
done.wait()
guard writer.status == .completed else { print("write failed: \(String(describing: writer.error))"); exit(1) }
print("wrote \(outURL.path) (\(frames) frames)")

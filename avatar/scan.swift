// scan.swift: video of a person -> textured 3D mesh, entirely on-device.
//
// Uses two frameworks that ship with macOS on Apple silicon (no Python, no CUDA, no cloud):
//   Vision     (VNGeneratePersonInstanceMaskRequest) cuts the main person out of every frame,
//              dropping the room and any bystanders
//   RealityKit (PhotogrammetrySession, a.k.a. Object Capture) reconstructs mesh + texture
// Masking matters on real footage: unmasked, a person turning in front of a wall and door came
// out as the front of the person wrapped in the door.
//
// Both capture styles work:
//   A) phone on a tripod, you turn slowly in place (or on a swivel chair) for one full turn
//   B) you stand still while a friend walks a full circle around you
// Either way: arms slightly out (A-pose), hold still, even lighting, ~20-40 s, whole body in frame.
//
// Build: swiftc -O scan.swift -o scan
// Run:   ./scan <video.mov|.mp4> <outDir> [frames=80] [preview|reduced|medium|full|raw]
// Out:   <outDir>/obj/ (OBJ+MTL+textures, Y-up) for three.js, Unity, Godot, Blender, or Mixamo
//        auto-rigging. Finder's Quick Look previews the .obj too.

import Accelerate
import AVFoundation
import Foundation
import RealityKit
import Vision

func fail(_ msg: String) -> Never {
    FileHandle.standardError.write(Data("error: \(msg)\n".utf8))
    exit(1)
}

let args = CommandLine.arguments
guard args.count >= 3 else {
    print("usage: scan <video> <outDir> [frames=80] [preview|reduced|medium|full|raw]")
    exit(2)
}
let videoURL = URL(fileURLWithPath: args[1])
let outDir = URL(fileURLWithPath: args[2], isDirectory: true)
let frameCount = args.count > 3 ? max(10, Int(args[3]) ?? 80) : 80
let details: [String: PhotogrammetrySession.Request.Detail] =
    ["preview": .preview, "reduced": .reduced, "medium": .medium, "full": .full, "raw": .raw]
guard let detail = details[args.count > 4 ? args[4] : "reduced"] else { fail("unknown detail level \(args[4])") }

guard PhotogrammetrySession.isSupported else { fail("Object Capture needs an Apple-silicon Mac") }
guard FileManager.default.fileExists(atPath: videoURL.path) else { fail("no such video: \(videoURL.path)") }
try FileManager.default.createDirectory(at: outDir.appendingPathComponent("obj"), withIntermediateDirectories: true)

// MARK: frames

func bgraBuffer(_ img: CGImage) -> CVPixelBuffer {
    var pb: CVPixelBuffer?
    let attrs = [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary
    CVPixelBufferCreate(nil, img.width, img.height, kCVPixelFormatType_32BGRA, attrs, &pb)
    guard let pb else { fail("could not allocate a frame buffer") }
    CVPixelBufferLockBaseAddress(pb, [])
    let ctx = CGContext(data: CVPixelBufferGetBaseAddress(pb), width: img.width, height: img.height,
                        bitsPerComponent: 8, bytesPerRow: CVPixelBufferGetBytesPerRow(pb),
                        space: CGColorSpaceCreateDeviceRGB(),
                        bitmapInfo: CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)
    ctx?.draw(img, in: CGRect(x: 0, y: 0, width: img.width, height: img.height))
    CVPixelBufferUnlockBaseAddress(pb, [])
    return pb
}

/// Label of the person covering the most pixels in Vision's instance map (0 = background).
// ponytail: "main person" = biggest in each frame, chosen per frame with no tracking. Holds while the
// subject is the closest person to the camera; someone walking right past the lens would win those
// frames (upgrade: pick the instance that overlaps the previous frame's choice).
func largestInstance(_ labels: CVPixelBuffer) -> Int? {
    CVPixelBufferLockBaseAddress(labels, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(labels, .readOnly) }
    let w = CVPixelBufferGetWidth(labels), h = CVPixelBufferGetHeight(labels)
    let row = CVPixelBufferGetBytesPerRow(labels)
    let px = CVPixelBufferGetBaseAddress(labels)!.assumingMemoryBound(to: UInt8.self)
    var counts = [Int](repeating: 0, count: 256)
    for y in 0..<h { for x in 0..<w { counts[Int(px[y * row + x])] += 1 } }
    counts[0] = 0
    let best = counts.indices.max { counts[$0] < counts[$1] }!
    return counts[best] > 0 ? best : nil
}

/// Mask of the main person at full resolution, as the 8-bit buffer Object Capture expects.
/// Bystanders are left out so they don't get baked into the model.
func personMask(_ frame: CVPixelBuffer) throws -> CVPixelBuffer? {
    let request = VNGeneratePersonInstanceMaskRequest()
    let handler = VNImageRequestHandler(cvPixelBuffer: frame)
    try handler.perform([request])
    guard let obs = request.results?.first, let main = largestInstance(obs.instanceMask) else { return nil }
    let soft = try obs.generateScaledMaskForImage(forInstances: IndexSet(integer: main), from: handler) // Float32 0...1

    let w = CVPixelBufferGetWidth(soft), h = CVPixelBufferGetHeight(soft)
    var out: CVPixelBuffer?
    CVPixelBufferCreate(nil, w, h, kCVPixelFormatType_OneComponent8,
                        [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary, &out)
    guard let out else { return nil }
    CVPixelBufferLockBaseAddress(soft, .readOnly)
    CVPixelBufferLockBaseAddress(out, [])
    defer { CVPixelBufferUnlockBaseAddress(soft, .readOnly); CVPixelBufferUnlockBaseAddress(out, []) }
    var src = vImage_Buffer(data: CVPixelBufferGetBaseAddress(soft), height: vImagePixelCount(h),
                            width: vImagePixelCount(w), rowBytes: CVPixelBufferGetBytesPerRow(soft))
    var dst = vImage_Buffer(data: CVPixelBufferGetBaseAddress(out), height: vImagePixelCount(h),
                            width: vImagePixelCount(w), rowBytes: CVPixelBufferGetBytesPerRow(out))
    // Keep the soft edge. A hard 50% cut was tried: it dropped heads and left floating hair shards.
    vImageConvert_PlanarFtoPlanar8(&src, &dst, 1, 0, vImage_Flags(kvImageNoFlags))
    return out
}

let asset = AVURLAsset(url: videoURL)
let duration = try await asset.load(.duration).seconds
guard duration > 0 else { fail("video has no frames") }
let generator = AVAssetImageGenerator(asset: asset)
generator.appliesPreferredTrackTransform = true // phone videos are stored sideways
generator.requestedTimeToleranceBefore = .zero  // otherwise frames snap to keyframes and repeat
generator.requestedTimeToleranceAfter = .zero
// ponytail: all frames are held in RAM (~10 MB each at 1920 px, so ~0.8 GB at 80 frames).
// Going past ~200 frames or 4K would need a lazy Sequence that decodes on demand.
generator.maximumSize = CGSize(width: 1920, height: 1920)

var frames: [(image: CVPixelBuffer, mask: CVPixelBuffer?)] = []
for i in 0..<frameCount {
    let t = CMTime(seconds: duration * (Double(i) + 0.5) / Double(frameCount), preferredTimescale: 600)
    let image = bgraBuffer(try await generator.image(at: t).image)
    frames.append((image, try personMask(image)))
    print("\rframes \(i + 1)/\(frameCount)", terminator: "")
    fflush(stdout)
}
print("")
let masked = frames.filter { $0.mask != nil }.count
if masked == 0 {
    print("warning: no person detected in any frame; falling back to Object Capture's own masking")
} else if masked < frameCount {
    print("note: no person detected in \(frameCount - masked) frames, skipped them")
}
let samples = frames.enumerated().compactMap { i, f -> PhotogrammetrySample? in
    if masked > 0 && f.mask == nil { return nil } // mixing in unmasked frames brings the room back
    var sample = PhotogrammetrySample(id: i, image: f.image)
    sample.objectMask = f.mask
    return sample
}
guard samples.count >= 10 else { fail("only \(samples.count) frames with a person in them; is your whole body in shot?") }

/// Object Capture often keeps a flat disc of floor around the feet. If the bottom of a foot has a horizontal
/// sheet clearly wider than the foot above it, drop every face that dips below just above that sheet. Costs
/// ~1% of height off the soles, hidden once the model stands on the ground. Each foot is trimmed on its own:
/// the scan's floor can be tilted, which leaves one foot's patch higher than the other's (Chris: by 2.5% of
/// his height), and then no single cut height takes both off.
func trimFloor(_ objURL: URL) throws {
    let lines = try String(contentsOf: objURL, encoding: .utf8).components(separatedBy: "\n")
    let verts: [SIMD3<Float>] = lines.filter { $0.hasPrefix("v ") }.map { l in
        let p = l.split(separator: " ").dropFirst().prefix(3).compactMap { Float($0) }
        return SIMD3(p[0], p[1], p[2])
    }
    guard let y0 = verts.map(\.y).min(), let y1 = verts.map(\.y).max(), y1 > y0 else { return }
    let bin = 0.005 * (y1 - y0) // 0.5% of height

    // Seen from above, the lower legs spread along the line between the feet: split the feet across it.
    let low = verts.filter { $0.y < y0 + 0.2 * (y1 - y0) }
    let mx = low.map(\.x).reduce(0, +) / Float(low.count), mz = low.map(\.z).reduce(0, +) / Float(low.count)
    var sxx: Float = 0, sxz: Float = 0, szz: Float = 0
    for v in low { sxx += (v.x - mx) * (v.x - mx); sxz += (v.x - mx) * (v.z - mz); szz += (v.z - mz) * (v.z - mz) }
    let a = 0.5 * atan2(2 * sxz, sxx - szz)
    func along(_ v: SIMD3<Float>) -> Float { (v.x - mx) * cos(a) + (v.z - mz) * sin(a) }
    let split = low.map(along).sorted()[low.count / 2]

    /// The height to cut one foot at, or -infinity if it stands on no floor patch.
    func cut(_ foot: [SIMD3<Float>]) -> Float {
        guard let f0 = foot.map(\.y).min() else { return -.infinity }
        var counts = [Int](repeating: 0, count: 10) // bottom 5%: the floor sheet is the densest band
        for v in foot where v.y < f0 + 10 * bin { counts[min(9, Int((v.y - f0) / bin))] += 1 }
        let floor = f0 + Float(counts.indices.max { counts[$0] < counts[$1] }!) * bin
        let cut = floor + 2 * bin
        func footprint(_ lo: Float, _ hi: Float) -> Float {
            let s = foot.filter { $0.y >= lo && $0.y < hi }
            guard s.count > 2 else { return 0 }
            let xs = s.map(\.x), zs = s.map(\.z)
            return (xs.max()! - xs.min()!) * (zs.max()! - zs.min()!)
        }
        // Measured per foot: floor patches were 2.3-4.7x the foot's footprint, scans without one 0.3x.
        // Without this check the "densest band" is just leg, and the cut would take the foot off.
        return footprint(floor, floor + bin) > 1.2 * footprint(cut + 2 * bin, cut + 6 * bin) ? cut : -.infinity
    }
    let cuts = [cut(verts.filter { along($0) < split }), cut(verts.filter { along($0) >= split })]
    guard cuts.contains(where: { $0 > -.infinity }) else { return }
    var dropped = 0
    let kept = lines.filter { l in
        guard l.hasPrefix("f ") else { return true }
        let below = l.split(separator: " ").dropFirst().contains { corner in
            guard let i = Int(corner.split(separator: "/")[0]), i > 0, i <= verts.count else { return false }
            return verts[i - 1].y < cuts[along(verts[i - 1]) < split ? 0 : 1]
        }
        if below { dropped += 1 }
        return !below
    }
    try kept.joined(separator: "\n").write(to: objURL, atomically: true, encoding: .utf8)
    print("trimmed floor patch: \(dropped) faces")
}

// MARK: reconstruction

var config = PhotogrammetrySession.Configuration()
config.sampleOrdering = .sequential // video frames are neighbours, which speeds up matching
config.featureSensitivity = .high   // skin and plain clothes have little texture
let session = try PhotogrammetrySession(input: samples, configuration: config)
let objDir = outDir.appendingPathComponent("obj", isDirectory: true)
// ponytail: the USDZ is requested and thrown away. Asking for the OBJ alone made the synthetic test
// scan collapse into a shell in 2 of 3 runs; USDZ first, then OBJ, held in 9 of 9. Why is internal
// to Object Capture. Only drop it after running test.sh several times in a row.
let scratchUSDZ = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".usdz")
try session.process(requests: [.modelFile(url: scratchUSDZ, detail: detail), .modelFile(url: objDir, detail: detail)])

var failed = false
outputs: for try await output in session.outputs {
    switch output {
    case .requestProgress(_, let fraction):
        print("\rreconstructing \(Int(fraction * 100))%", terminator: "")
        fflush(stdout)
    case .requestComplete(_, .modelFile(let url)) where url != scratchUSDZ:
        print("\nwrote \(url.path)")
    case .requestError(_, let error):
        print("\nrequest failed: \(error)")
        failed = true
    case .invalidSample(let id, let reason):
        print("\nframe \(id) rejected: \(reason)")
    case .processingCancelled:
        fail("cancelled")
    case .processingComplete:
        break outputs
    default:
        break
    }
}
try? FileManager.default.removeItem(at: scratchUSDZ)
if failed { exit(1) }
for file in try FileManager.default.contentsOfDirectory(at: objDir, includingPropertiesForKeys: nil) {
    if file.pathExtension == "obj" { try trimFloor(file) }
    if file.pathExtension == "usda" { try FileManager.default.removeItem(at: file) } // untrimmed duplicate
}

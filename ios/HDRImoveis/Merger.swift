import CoreGraphics
import Foundation
import ImageIO

/// Alinhamento (Median Threshold Bitmap) + fusão de exposições (Mertens).
enum Merger {
    struct Plane { var d: [Float]; let w: Int; let h: Int }

    static func decode(_ data: Data, maxSide: Int) -> CGImage? {
        guard let src = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        let opts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxSide,
        ]
        return CGImageSourceCreateThumbnailAtIndex(src, 0, opts as CFDictionary)
    }

    static let srgb = CGColorSpace(name: CGColorSpace.sRGB)!

    static func rgba(_ img: CGImage, w: Int, h: Int) -> [UInt8] {
        var buf = [UInt8](repeating: 0, count: w * h * 4)
        buf.withUnsafeMutableBytes { p in
            let ctx = CGContext(data: p.baseAddress, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
                                space: srgb, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
            ctx.interpolationQuality = .high
            ctx.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))
        }
        return buf
    }

    static func merge(_ datas: [Data], maxSide: Int) -> CGImage? {
        let decoded = datas.compactMap { decode($0, maxSide: maxSide) }
        guard decoded.count >= 2 else { return nil }
        let w = decoded[0].width, h = decoded[0].height
        var imgs = decoded.map { rgba($0, w: w, h: h) }
        imgs = align(imgs, w: w, h: h)
        return fuse(imgs, w: w, h: h)
    }

    // MARK: - Alinhamento

    struct Bits { var tb: [UInt8]; var eb: [UInt8]; let w: Int; let h: Int }

    static func gray(_ rgba: [UInt8], _ n: Int) -> [UInt8] {
        var g = [UInt8](repeating: 0, count: n)
        for i in 0..<n {
            let j = i * 4
            g[i] = UInt8((54 * Int(rgba[j]) + 183 * Int(rgba[j + 1]) + 19 * Int(rgba[j + 2])) >> 8)
        }
        return g
    }

    static func bits(_ g: [UInt8], w: Int, h: Int) -> Bits {
        var hist = [Int](repeating: 0, count: 256)
        for v in g { hist[Int(v)] += 1 }
        var acc = 0, m = 128
        for v in 0..<256 { acc += hist[v]; if acc >= g.count / 2 { m = v; break } }
        var tb = [UInt8](repeating: 0, count: g.count), eb = tb
        for i in 0..<g.count {
            let v = Int(g[i])
            tb[i] = v > m ? 1 : 0
            eb[i] = (v < m - 4 || v > m + 4) ? 1 : 0
        }
        return Bits(tb: tb, eb: eb, w: w, h: h)
    }

    static func pyramid(_ gray0: [UInt8], w: Int, h: Int, levels: Int) -> [Bits] {
        var out: [Bits] = []
        var g = gray0, cw = w, ch = h
        for l in 0..<levels {
            out.append(bits(g, w: cw, h: ch))
            if l == levels - 1 { break }
            let nw = cw / 2, nh = ch / 2
            var n = [UInt8](repeating: 0, count: nw * nh)
            for y in 0..<nh {
                let r0 = 2 * y * cw, r1 = r0 + cw
                for x in 0..<nw {
                    let s = Int(g[r0 + 2 * x]) + Int(g[r0 + 2 * x + 1]) + Int(g[r1 + 2 * x]) + Int(g[r1 + 2 * x + 1])
                    n[y * nw + x] = UInt8(s >> 2)
                }
            }
            g = n; cw = nw; ch = nh
        }
        return out
    }

    static func xorError(_ a: Bits, _ b: Bits, _ dx: Int, _ dy: Int) -> Int {
        let w = a.w, h = a.h
        let x0 = max(0, -dx), x1 = min(w, w - dx), y0 = max(0, -dy), y1 = min(h, h - dy)
        guard x1 > x0, y1 > y0 else { return Int.max }
        var err = 0
        for y in y0..<y1 {
            var ia = y * w + x0, ib = (y + dy) * w + x0 + dx
            for _ in x0..<x1 {
                err += Int((a.tb[ia] ^ b.tb[ib]) & a.eb[ia] & b.eb[ib])
                ia += 1; ib += 1
            }
        }
        return err
    }

    static func align(_ imgs: [[UInt8]], w: Int, h: Int) -> [[UInt8]] {
        let n = w * h
        let levels = max(1, min(7, Int(log2(Double(min(w, h)) / 32))))
        let ref = imgs.count / 2
        let refPyr = pyramid(gray(imgs[ref], n), w: w, h: h, levels: levels)
        return imgs.enumerated().map { i, img in
            if i == ref { return img }
            let pyr = pyramid(gray(img, n), w: w, h: h, levels: levels)
            var dx = 0, dy = 0
            for l in stride(from: levels - 1, through: 0, by: -1) {
                dx *= 2; dy *= 2
                var best = Int.max, bx = dx, by = dy
                for oy in -1...1 { for ox in -1...1 {
                    let e = xorError(refPyr[l], pyr[l], dx + ox, dy + oy)
                    if e < best { best = e; bx = dx + ox; by = dy + oy }
                } }
                dx = bx; dy = by
            }
            if dx == 0 && dy == 0 { return img }
            var out = [UInt8](repeating: 255, count: img.count)
            for y in 0..<h {
                let sy = min(h - 1, max(0, y + dy))
                for x in 0..<w {
                    let sx = min(w - 1, max(0, x + dx))
                    let s = (sy * w + sx) * 4, d = (y * w + x) * 4
                    out[d] = img[s]; out[d + 1] = img[s + 1]; out[d + 2] = img[s + 2]
                }
            }
            return out
        }
    }

    // MARK: - Pirâmides

    static func down(_ s: Plane) -> Plane {
        let w = s.w, h = s.h, nw = (w + 1) / 2, nh = (h + 1) / 2
        var tmp = [Float](repeating: 0, count: nw * h), dst = [Float](repeating: 0, count: nw * nh)
        @inline(__always) func cx(_ x: Int) -> Int { x < 0 ? -x : (x >= w ? 2 * w - 2 - x : x) }
        @inline(__always) func cy(_ y: Int) -> Int { y < 0 ? -y : (y >= h ? 2 * h - 2 - y : y) }
        let src = s.d
        for y in 0..<h {
            let r = y * w
            for x in 0..<nw {
                let c = 2 * x
                let v = src[r + cx(c - 2)] + 4 * src[r + cx(c - 1)] + 6 * src[r + c] + 4 * src[r + cx(c + 1)] + src[r + cx(c + 2)]
                tmp[y * nw + x] = v / 16
            }
        }
        for y in 0..<nh {
            let c = 2 * y
            let a = cy(c - 2) * nw, b = cy(c - 1) * nw, m = c * nw, d = cy(c + 1) * nw, e = cy(c + 2) * nw
            for x in 0..<nw {
                let v = tmp[a + x] + 4 * tmp[b + x] + 6 * tmp[m + x] + 4 * tmp[d + x] + tmp[e + x]
                dst[y * nw + x] = v / 16
            }
        }
        return Plane(d: dst, w: nw, h: nh)
    }

    static func up(_ s: Plane, _ tw: Int, _ th: Int) -> [Float] {
        let sw = s.w, sh = s.h, src = s.d
        var tmp = [Float](repeating: 0, count: tw * sh), dst = [Float](repeating: 0, count: tw * th)
        @inline(__always) func clx(_ i: Int) -> Int { i < 0 ? 0 : (i >= sw ? sw - 1 : i) }
        @inline(__always) func cly(_ i: Int) -> Int { i < 0 ? 0 : (i >= sh ? sh - 1 : i) }
        for y in 0..<sh {
            let r = y * sw
            for x in 0..<tw {
                let j = x >> 1
                tmp[y * tw + x] = (x & 1) == 1
                    ? (src[r + clx(j)] + src[r + clx(j + 1)]) / 2
                    : (src[r + clx(j - 1)] + 6 * src[r + clx(j)] + src[r + clx(j + 1)]) / 8
            }
        }
        for y in 0..<th {
            let j = y >> 1
            if (y & 1) == 1 {
                let a = cly(j) * tw, b = cly(j + 1) * tw
                for x in 0..<tw { dst[y * tw + x] = (tmp[a + x] + tmp[b + x]) / 2 }
            } else {
                let a = cly(j - 1) * tw, b = cly(j) * tw, c = cly(j + 1) * tw
                for x in 0..<tw { dst[y * tw + x] = (tmp[a + x] + 6 * tmp[b + x] + tmp[c + x]) / 8 }
            }
        }
        return dst
    }

    static func gauss(_ p: Plane, levels: Int) -> [Plane] {
        var out = [p]
        for _ in 1..<levels { out.append(down(out.last!)) }
        return out
    }

    static func laplace(_ p: Plane, levels: Int) -> [Plane] {
        var g = gauss(p, levels: levels)
        for l in 0..<(levels - 1) {
            let u = up(g[l + 1], g[l].w, g[l].h)
            for i in 0..<u.count { g[l].d[i] -= u[i] }
        }
        return g
    }

    // MARK: - Fusão

    static func weight(_ rgba: [UInt8], w: Int, h: Int) -> [Float] {
        let n = w * h
        var lum = [Float](repeating: 0, count: n), wt = lum
        let sig2: Float = 2 * 0.2 * 0.2
        for i in 0..<n {
            let j = i * 4
            let r = Float(rgba[j]) / 255, g = Float(rgba[j + 1]) / 255, b = Float(rgba[j + 2]) / 255
            let mu = (r + g + b) / 3
            lum[i] = mu
            let sat = sqrt(((r - mu) * (r - mu) + (g - mu) * (g - mu) + (b - mu) * (b - mu)) / 3)
            let ex = exp(-((r - 0.5) * (r - 0.5) + (g - 0.5) * (g - 0.5) + (b - 0.5) * (b - 0.5)) / sig2)
            wt[i] = (sat + 0.05) * ex
        }
        for y in 0..<h {
            let yu = y > 0 ? y - 1 : 1, yd = y < h - 1 ? y + 1 : h - 2
            for x in 0..<w {
                let xl = x > 0 ? x - 1 : 1, xr = x < w - 1 ? x + 1 : w - 2, i = y * w + x
                let c = abs(4 * lum[i] - lum[yu * w + x] - lum[yd * w + x] - lum[y * w + xl] - lum[y * w + xr])
                wt[i] = wt[i] * (c + 0.02) + 1e-12
            }
        }
        return wt
    }

    final class Acc { var levels: [Plane] = [] }

    static func fuse(_ imgs: [[UInt8]], w: Int, h: Int) -> CGImage? {
        let n = w * h
        let levels = max(1, min(9, Int(log2(Double(min(w, h)))) - 2))
        var weights = [[Float]](repeating: [], count: imgs.count)
        for k in 0..<imgs.count { weights[k] = weight(imgs[k], w: w, h: h) }
        var sum = [Float](repeating: 0, count: n)
        for wt in weights { for i in 0..<n { sum[i] += wt[i] } }
        for k in 0..<weights.count { for i in 0..<n { weights[k][i] /= sum[i] } }

        let accs = [Acc(), Acc(), Acc()]
        for k in 0..<imgs.count {
            let wp = gauss(Plane(d: weights[k], w: w, h: h), levels: levels)
            weights[k] = []
            let img = imgs[k]
            DispatchQueue.concurrentPerform(iterations: 3) { c in
                var ch = [Float](repeating: 0, count: n)
                for i in 0..<n { ch[i] = Float(img[i * 4 + c]) / 255 }
                let lp = laplace(Plane(d: ch, w: w, h: h), levels: levels)
                let acc = accs[c]
                if acc.levels.isEmpty { acc.levels = lp.map { Plane(d: [Float](repeating: 0, count: $0.d.count), w: $0.w, h: $0.h) } }
                for l in 0..<levels {
                    let L = lp[l].d, W = wp[l].d
                    for i in 0..<L.count { acc.levels[l].d[i] += L[i] * W[i] }
                }
            }
        }

        var chans = [[Float]](repeating: [], count: 3)
        let out3 = accs.map { acc -> [Float] in
            var cur = acc.levels[levels - 1]
            for l in stride(from: levels - 2, through: 0, by: -1) {
                var u = up(cur, acc.levels[l].w, acc.levels[l].h)
                let L = acc.levels[l].d
                for i in 0..<u.count { u[i] += L[i] }
                cur = Plane(d: u, w: acc.levels[l].w, h: acc.levels[l].h)
            }
            return cur.d
        }
        chans = out3
        return finish(chans, w: w, h: h)
    }

    static func finish(_ ch: [[Float]], w: Int, h: Int) -> CGImage? {
        let n = w * h, bins = 4096
        var hist = [Int](repeating: 0, count: bins)
        let R = ch[0], G = ch[1], B = ch[2]
        for i in 0..<n {
            let v = (R[i] + G[i] + B[i]) / 3
            hist[min(bins - 1, max(0, Int((v * Float(bins - 1)).rounded())))] += 1
        }
        func pct(_ p: Double) -> Float {
            var acc = 0
            for b in 0..<bins { acc += hist[b]; if Double(acc) >= p * Double(n) { return Float(b) / Float(bins - 1) } }
            return 1
        }
        let lo = min(pct(0.001), 0.04), hi = max(pct(0.999), 0.85)
        let k = 255 / max(0.001, hi - lo)
        var px = [UInt8](repeating: 255, count: n * 4)
        @inline(__always) func q(_ v: Float) -> UInt8 { UInt8(max(0, min(255, (v - lo) * k))) }
        for i in 0..<n {
            px[i * 4] = q(R[i]); px[i * 4 + 1] = q(G[i]); px[i * 4 + 2] = q(B[i])
        }
        let data = Data(px) as CFData
        guard let prov = CGDataProvider(data: data) else { return nil }
        return CGImage(width: w, height: h, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: w * 4, space: srgb,
                       bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue),
                       provider: prov, decode: nil, shouldInterpolate: true, intent: .defaultIntent)
    }
}

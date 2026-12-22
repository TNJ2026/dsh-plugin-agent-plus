// macOS offline extractive control. The only output is aggregate counts.
import Foundation
import NaturalLanguage

let zh = NLEmbedding.sentenceEmbedding(for: .simplifiedChinese)
let en = NLEmbedding.sentenceEmbedding(for: .english)
guard zh != nil && en != nil else { exit(2) }

func dot(_ a: [Double], _ b: [Double]) -> Double {
    zip(a,b).reduce(0) { $0 + $1.0 * $1.1 }
}

func unit(_ a: [Double]) -> [Double] {
    let length = max(1e-9, sqrt(dot(a,a)))
    return a.map { $0 / length }
}

// English text uses about one unit per three ASCII bytes. Reserve one
// unit per non-ASCII scalar. This is a proxy, not a provider tokenizer.
func units(_ s: String) -> Int {
    (s.unicodeScalars.reduce(0) { $0 + ($1.isASCII ? 1 : 3) } + 2) / 3
}

while let line = readLine() {
    let start = ProcessInfo.processInfo.systemUptime
    let blocks = try JSONDecoder().decode([String].self, from: Data(line.utf8))
    var parts = [Substring]()
    for block in blocks {
        var text = block[...]
        while !text.isEmpty {
            let part = text.prefix(220)
            parts.append(part)
            text = text.dropFirst(part.count)
        }
    }
    let useChinese = parts.lazy.flatMap { $0.unicodeScalars }.filter { (0x4e00...0x9fff).contains($0.value) }.prefix(50).count >= 50
    let model = (useChinese ? zh : en)!
    var center = Array(repeating:0.0,count:model.dimension)
    var samples = [(Int,[Double])]()
    for (i,part) in parts.enumerated() {
        if let raw = model.vector(for:String(part)) {
            let vec = unit(raw)
            for j in center.indices { center[j] += vec[j] }
            samples.append((i,vec))
        }
    }
    center = unit(center)
    var selected = [(Int,[Double])]()
    var remaining = 512
    for (i,v) in samples.sorted(by:{ dot($0.1,center) > dot($1.1,center) }) {
        let n = units(String(parts[i])) + 1
        if n > remaining || selected.contains(where:{ dot(v,$0.1) > 0.9 }) { continue }
        selected.append((i,v))
        remaining -= n
        if remaining < 5 { break }
    }
    let summary = selected.sorted(by:{$0.0 < $1.0}).map { String(parts[$0.0]) }.joined(separator:"\n")
    guard !summary.isEmpty else { exit(3) }
    let seconds = ProcessInfo.processInfo.systemUptime - start
    print("\(units(summary)) \(samples.count) \(selected.count) \(seconds)")
}

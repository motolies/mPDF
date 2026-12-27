//! 지정한 합성 스캔 한 쪽을 반복해서 분석·압축합니다. 원본은 수정하지 않습니다.
use mpdf_scan::{analysis::analyze, *};
fn main() -> Result<()> {
    let args: Vec<_> = std::env::args().collect();
    let src = metadata(std::path::Path::new(&args[1]))?.remove(0);
    let count = args[2].parse::<usize>()?;
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(args[3].parse()?)
        .build()?;
    let start = std::time::Instant::now();
    let results = pool.install(|| {
        (0..count)
            .into_par_iter()
            .map(|_| src.process(|im| Ok(analyze(&im).fingerprint)))
            .collect::<Result<Vec<_>>>()
    })?;
    assert!(results.iter().all(|v| v == &results[0]));
    let analysis = start.elapsed();
    let encoded = pool.install(|| {
        (0..count)
            .into_par_iter()
            .map(|_| encode(&src, 2000, 90).map(|v| v.data.len()))
            .collect::<Result<Vec<_>>>()
    })?;
    assert!(encoded.iter().all(|n| n == &encoded[0]));
    println!(
        "workers={} pages={count} analysis={analysis:?} encode={:?} bytes={}",
        args[3],
        start.elapsed() - analysis,
        encoded[0]
    );
    Ok(())
}

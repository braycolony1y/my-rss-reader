export function hanoiCoverage(cosine = 0.92, pubDate = new Date().toISOString()) {
  const side = Math.sqrt(1 - cosine ** 2);
  const make = (host, title, description, offset) => ({
    articleKey: `https://${host}/story`, link: `https://${host}/story`, feedTitle: host,
    title, description, content: description, language: 'vi', smartCategory: 'news_vietnam',
    pubDate, _status: 'UNCHANGED', _vec: Float32Array.of(cosine, offset)
  });
  const gasLead = 'Tại Hà Nội, Thiếu tướng Nguyễn Đức Long thông tin vụ nổ khí gas trên phố Nguyễn Văn Tuyết làm 7 người chết.';
  const fraudLead = 'Tại Hà Nội, Thiếu tướng Nguyễn Đức Long thông tin đã khởi tố 359 bị can trong vụ lừa đảo kỳ nghỉ.';
  const gas = [
    make('nhandan.vn', 'Công an thành phố Hà Nội điều tra nguồn cung cấp khí gas trong vụ nổ trên phố Nguyễn Văn Tuyết', gasLead, side),
    make('vietnamplus.vn', 'Công an Hà Nội công bố nguyên nhân vụ nổ ở phố Nguyễn Văn Tuyết', gasLead, side)
  ];
  const fraud = [
    make('vtv.vn', 'Khởi tố 359 bị can trong các vụ lừa đảo kỳ nghỉ dưỡng, chiếm đoạt hơn 3.200 tỷ đồng', fraudLead, -side),
    make('dantri.com.vn', 'Công an Hà Nội khởi tố 359 người trong vụ án "lừa đảo kỳ nghỉ"', fraudLead, -side)
  ];
  const roundup = make('cand.vn', 'Công an TP Hà Nội thông tin về vụ nổ trên phố Nguyễn Văn Tuyết và vụ lừa đảo kỳ nghỉ', gasLead + ' ' + fraudLead, 0);
  roundup._vec = Float32Array.of(1, 0);
  return { gas, fraud, roundup };
}

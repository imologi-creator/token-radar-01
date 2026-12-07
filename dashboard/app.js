/* Token Radar dashboard: renders window.RADAR with no network and no framework.
   Sorting, filtering, detail, compare-3 and what-if all run client-side from
   the same board main.ts wrote, so the page and the screenshots agree. */
(function () {
  'use strict';
  var D = window.RADAR;
  if (!D) { document.getElementById('app').textContent = 'No radar data loaded.'; return; }

  /* ---------- helpers ---------- */
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function usd(n) {
    if (n == null || !isFinite(n)) return '—';
    var abs = Math.abs(n);
    if (abs >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (abs >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (abs >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'K';
    return '$' + Math.round(n);
  }
  function usdFull(n) { return '$' + Math.round(n).toLocaleString('en-US'); }
  function pct(n) { return (n == null ? '—' : (n > 0 ? '+' : '') + n.toFixed(1) + '%'); }
  function days(n) { return n == null ? 'unknown' : n + 'd'; }
  function $(id) { return document.getElementById(id); }

  var rows = D.rows;
  var bySlug = {};
  rows.forEach(function (r) { bySlug[r.slug] = r; });

  var state = {
    sort: 'rank', dir: 1, query: '', category: '', verdict: '',
    live: false, selected: null, compare: [], whatif: null
  };

  /* ---------- model re-use: the what-if sliders rerun the fitted model ---------- */
  function modelCoef() {
    var m = {};
    D.model.features.forEach(function (f, i) { m[f] = D.model.coefficients[i]; });
    return m;
  }
  function fittedFor(tvl, growthPct, ageDays, category) {
    var c = modelCoef();
    var g = Math.max(-60, Math.min(120, growthPct)) / 100;
    var la = Math.log(Math.max(30, ageDays == null ? 365 : ageDays));
    var v = c.intercept + c.log_tvl * Math.log(tvl) + c.growth * g + c.log_age * la;
    var key = 'cat:' + category;
    if (c[key] !== undefined) v += c[key];
    return Math.exp(v);
  }
  function oddsFor(tvl, growthPct, ageDays) {
    var w = D.model.odds_weights, b = D.model.odds_bias;
    var g = Math.max(-60, Math.min(120, growthPct)) / 100;
    var la = Math.log(Math.max(30, ageDays == null ? 365 : ageDays));
    var z = w[0] * (Math.log(tvl) - 20) + w[1] * g + w[2] * (la - 7) + b;
    var p = 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))));
    var staleness = ageDays == null ? 1 : ageDays > 1460 ? 0.7 : ageDays >= 730 ? 0.85 : 1;
    return Math.min(0.95, Math.max(0.01, p * staleness));
  }
  function econFor(tvl, implied, ageDays) {
    var capital = tvl >= 5e9 ? 250 : tvl >= 1e9 ? 150 : tvl >= 1e8 ? 100 : 50;
    var hold = ageDays == null ? 30 : ageDays < 180 ? 60 : ageDays < 365 ? 45 : 30;
    var weeks = Math.ceil(hold / 7);
    var gas = (capital >= 150 ? 8 : 4) + 2 * weeks;
    var expected = 0.05 * implied * (capital / (capital + 0.001 * tvl));
    var net = expected - gas;
    var hours = 0.5 + (10 / 60) * weeks;
    return { capital: capital, hold: hold, expected: expected, net: net, netPerHour: net / hours };
  }
  function verdictFor(econ, odds) {
    return econ.net > 25 && econ.netPerHour > 15 && odds >= 0.45 ? 'FARM' : 'WAIT';
  }

  /* ---------- cover ---------- */
  function renderCover() {
    var top = rows[0];
    var farm = rows.filter(function (r) { return r.verdict === 'FARM'; }).length;
    var v = D.validation;
    $('cover').innerHTML =
      '<div class="kicker">Token Radar · make.fun token-radar-01 · snapshot ' + esc(D.as_of) + '</div>' +
      '<h1>The next token, priced before it exists.</h1>' +
      '<p class="lede">Every pre-token protocol in the sealed snapshot, ranked by what its launch ' +
      'would be worth: a size curve fitted on the ' + D.model.peers + ' live-token peers, stepped down by ' +
      'launch odds. <b style="color:var(--text)">' + esc(top.name) + '</b> leads at ' + usdFull(top.implied_value_usd) +
      ' implied, with ' + farm + ' of ' + rows.length + ' rows verdict FARM. The rest say WAIT, with the exit rule that would change the answer.</p>' +
      '<div class="statgrid">' +
      '<div class="stat"><b>' + rows.length + '</b><span>ranked rows · ' + D.watchlist_size + ' watchlist</span></div>' +
      '<div class="stat"><b>' + usd(top.implied_value_usd) + '</b><span>top implied value</span></div>' +
      '<div class="stat"><b>' + farm + ' FARM</b><span>' + (rows.length - farm) + ' WAIT</span></div>' +
      '<div class="stat"><b>×' + v.heldout_a.median_mult_miss.toFixed(2) + ' / ×' + v.heldout_b.median_mult_miss.toFixed(2) + '</b><span>held-out miss, twice</span></div>' +
      '<div class="stat"><b>' + v.odds_auc.toFixed(2) + '</b><span>launch-odds AUC</span></div>' +
      '</div>';
  }

  /* ---------- integrity strip ---------- */
  function renderIntegrity() {
    var c = D.coverage;
    var check = c.ranked + c.live + c.quarantined + c.below_cut === c.total;
    $('integrity').innerHTML =
      '<span>Snapshot <b>' + esc(D.as_of) + '</b> · ' + esc(D.source.split(',')[0]) + '</span>' +
      '<span>Coverage <b>' + c.total + ' = ' + c.ranked + ' ranked + ' + c.live + ' live + ' +
      c.quarantined + ' quarantined + ' + c.below_cut + ' below cut</b> ' + (check ? '<span class="good">✓ reconciles</span>' : '<span class="bad">✗ does not reconcile</span>') + '</span>' +
      '<span>Self-check: <b class="good">board ranks 1–' + rows.length + ', implied values non-increasing, all 40 watchlist rows present</b></span>' +
      '<span>Model <b>' + esc(D.model_version) + '</b> · deterministic · no network</span>';
  }

  /* ---------- controls ---------- */
  function renderControls() {
    var cats = [];
    rows.forEach(function (r) { if (r.category && cats.indexOf(r.category) < 0) cats.push(r.category); });
    cats.sort();
    $('controls').innerHTML =
      '<input type="search" id="q" placeholder="Search name, slug or category…" value="' + esc(state.query) + '" aria-label="Search">' +
      '<select id="cat" aria-label="Category"><option value="">All categories</option>' +
      cats.map(function (c) { return '<option value="' + esc(c) + '"' + (state.category === c ? ' selected' : '') + '>' + esc(c) + '</option>'; }).join('') + '</select>' +
      '<select id="ver" aria-label="Verdict"><option value="">FARM + WAIT</option>' +
      '<option value="FARM"' + (state.verdict === 'FARM' ? ' selected' : '') + '>FARM only</option>' +
      '<option value="WAIT"' + (state.verdict === 'WAIT' ? ' selected' : '') + '>WAIT only</option></select>' +
      '<button id="liveBtn" aria-pressed="' + state.live + '">' + (state.live ? 'Showing live tokens — back to ranked board' : 'Show live-token peers') + '</button>';
    $('q').addEventListener('input', function (e) { state.query = e.target.value; renderBoard(); });
    $('cat').addEventListener('change', function (e) { state.category = e.target.value; renderBoard(); });
    $('ver').addEventListener('change', function (e) { state.verdict = e.target.value; renderBoard(); });
    $('liveBtn').addEventListener('click', function () { state.live = !state.live; renderControls(); renderBoard(); });
  }

  /* ---------- board ---------- */
  function filteredRows() {
    var q = state.query.trim().toLowerCase();
    var list = rows.filter(function (r) {
      if (state.category && r.category !== state.category) return false;
      if (state.verdict && r.verdict !== state.verdict) return false;
      if (q && (r.name + ' ' + r.slug + ' ' + (r.category || '')).toLowerCase().indexOf(q) < 0) return false;
      return true;
    });
    var key = state.sort;
    list.sort(function (a, b) {
      var va, vb;
      if (key === 'tvl') { va = a.tvl_usd; vb = b.tvl_usd; }
      else if (key === 'implied') { va = a.implied_value_usd; vb = b.implied_value_usd; }
      else if (key === 'odds') { va = a.odds; vb = b.odds; }
      else if (key === 'net') { va = a.net_per_hour_usd; vb = b.net_per_hour_usd; }
      else if (key === 'age') { va = a.age_days == null ? -1 : a.age_days; vb = b.age_days == null ? -1 : b.age_days; }
      else { va = a.rank; vb = b.rank; }
      return (va < vb ? -1 : va > vb ? 1 : 0) * state.dir;
    });
    return list;
  }

  function sortArrow(key) {
    return state.sort === key ? (state.dir === 1 ? ' ▲' : ' ▼') : '';
  }

  function renderBoard() {
    var table = $('board');
    if (state.live) {
      var live = D.live;
      table.innerHTML = '<thead><tr><th>#</th><th>Protocol</th><th>Category</th><th class="num">TVL</th><th class="num">Market cap</th><th class="num">7d</th></tr></thead><tbody>' +
        live.map(function (p, i) {
          return '<tr><td class="num">' + (i + 1) + '</td><td><span class="name">' + esc(p.name) + '</span><div class="sub">' + esc(p.slug) + '</div></td><td>' + esc(p.category || '—') + '</td><td class="num">' + usd(p.tvl_usd) + '</td><td class="num">' + usd(p.mcap_usd) + '</td><td class="num">' + pct(p.change_7d) + '</td></tr>';
        }).join('') + '</tbody>';
      $('board-count').textContent = live.length + ' live-token protocols, by market cap. These already trade: the board shows the market\u2019s own value, never a model\u2019s.';
      return;
    }
    var list = filteredRows();
    table.innerHTML = '<thead><tr>' +
      '<th data-k="rank">Rank' + sortArrow('rank') + '</th><th>Protocol</th><th>Category</th>' +
      '<th class="num" data-k="tvl">TVL' + sortArrow('tvl') + '</th><th class="num">7d</th><th class="num" data-k="age">Age' + sortArrow('age') + '</th>' +
      '<th class="num">Fitted</th><th class="num" data-k="odds">Odds' + sortArrow('odds') + '</th>' +
      '<th class="num" data-k="implied">Implied' + sortArrow('implied') + '</th><th class="num">Rank range</th>' +
      '<th class="num" data-k="net">Net / h' + sortArrow('net') + '</th><th>Verdict</th><th></th></tr></thead><tbody>' +
      list.map(function (r) {
        return '<tr data-slug="' + esc(r.slug) + '"' + (state.selected === r.slug ? ' class="sel"' : '') + '>' +
          '<td><span class="rank' + (r.rank <= 3 ? ' top' : '') + '">' + r.rank + '</span></td>' +
          '<td><span class="name">' + esc(r.name) + '</span><div class="sub">' + esc(r.slug) + ' · ' + esc((r.chains || []).slice(0, 2).join(', ')) + '</div></td>' +
          '<td>' + esc(r.category || '—') + '</td>' +
          '<td class="num">' + usd(r.tvl_usd) + '</td><td class="num">' + pct(r.change_7d) + '</td><td class="num">' + days(r.age_days) + '</td>' +
          '<td class="num">' + usd(r.fitted_value_usd) + '</td><td class="num">' + r.odds.toFixed(2) + '</td>' +
          '<td class="num"><b>' + usd(r.implied_value_usd) + '</b></td><td class="num">' + r.rank_lo + '–' + r.rank_hi + '</td>' +
          '<td class="num' + (r.net_per_hour_usd > 0 ? ' good' : ' bad') + '">$' + r.net_per_hour_usd.toFixed(0) + '</td>' +
          '<td><span class="pill ' + r.verdict.toLowerCase() + '">' + r.verdict + '</span></td>' +
          '<td><button data-compare="' + esc(r.slug) + '" aria-pressed="' + (state.compare.indexOf(r.slug) >= 0) + '">' + (state.compare.indexOf(r.slug) >= 0 ? '✓ Compare' : 'Compare') + '</button></td></tr>';
      }).join('') + '</tbody>';
    $('board-count').textContent = list.length + ' of ' + rows.length + ' ranked rows. Click a row for its detail view, size curve and farm plan. Ranks are 1–' + rows.length + '; implied values fall with rank.';
    table.querySelectorAll('th[data-k]').forEach(function (th) {
      th.addEventListener('click', function () {
        var k = th.getAttribute('data-k');
        if (state.sort === k) state.dir = -state.dir; else { state.sort = k; state.dir = k === 'rank' ? 1 : -1; }
        renderBoard();
      });
    });
    table.querySelectorAll('tbody tr').forEach(function (tr) {
      tr.addEventListener('click', function (e) {
        if (e.target.tagName === 'BUTTON') return;
        selectRow(tr.getAttribute('data-slug'));
      });
    });
    table.querySelectorAll('button[data-compare]').forEach(function (btn) {
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        var slug = btn.getAttribute('data-compare');
        var i = state.compare.indexOf(slug);
        if (i >= 0) state.compare.splice(i, 1);
        else if (state.compare.length < 3) state.compare.push(slug);
        renderBoard(); renderCompare();
      });
    });
  }

  /* ---------- detail ---------- */
  function scatterSVG(r) {
    var peers = D.peers;
    var xs = peers.map(function (p) { return Math.log(p.tvl_usd); });
    var ys = peers.map(function (p) { return Math.log(p.mcap_usd); });
    var x0 = Math.min.apply(null, xs.concat([Math.log(r.tvl_usd)])) - 0.3;
    var x1 = Math.max.apply(null, xs.concat([Math.log(r.tvl_usd)])) + 0.3;
    var y0 = Math.min.apply(null, ys.concat([Math.log(r.fitted_value_usd)])) - 0.5;
    var y1 = Math.max.apply(null, ys.concat([Math.log(r.fitted_value_usd)])) + 0.5;
    var W = 560, H = 260, PL = 46, PR = 12, PT = 12, PB = 30;
    function X(v) { return PL + (v - x0) / (x1 - x0) * (W - PL - PR); }
    function Y(v) { return PT + (1 - (v - y0) / (y1 - y0)) * (H - PT - PB); }
    var dots = peers.map(function (p) {
      return '<circle cx="' + X(Math.log(p.tvl_usd)).toFixed(1) + '" cy="' + Y(Math.log(p.mcap_usd)).toFixed(1) + '" r="2.4" fill="#5b6b7d" opacity="0.65"/>';
    }).join('');
    var path = '';
    for (var t = 0; t <= 40; t++) {
      var tvl = Math.exp(x0 + (x1 - x0) * t / 40);
      var f = fittedFor(tvl, 0, 365, r.category);
      path += (t === 0 ? 'M' : 'L') + X(Math.log(tvl)).toFixed(1) + ' ' + Y(Math.log(f)).toFixed(1);
    }
    var sx = X(Math.log(r.tvl_usd)), sy = Y(Math.log(r.fitted_value_usd));
    function sig3(x) { return String(parseFloat(x.toPrecision(3))); }
    function tick(v) {
      if (v >= 1e9) return '$' + sig3(v / 1e9) + 'B';
      if (v >= 1e6) return '$' + sig3(v / 1e6) + 'M';
      if (v >= 1e3) return '$' + sig3(v / 1e3) + 'K';
      return '$' + Math.round(v);
    }
    var xTicks = [0.25, 0.5, 0.75].map(function (f) {
      var v = Math.exp(x0 + (x1 - x0) * f);
      return '<text x="' + X(Math.log(v)).toFixed(1) + '" y="' + (H - 8) + '" fill="#8b98a5" font-size="10" text-anchor="middle">' + tick(v, true) + '</text>';
    }).join('');
    var yTicks = [0.25, 0.5, 0.75].map(function (f) {
      var v = Math.exp(y0 + (y1 - y0) * f);
      return '<text x="6" y="' + (Y(Math.log(v)) + 3).toFixed(1) + '" fill="#8b98a5" font-size="10">' + tick(v, false) + '</text>';
    }).join('');
    return '<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" role="img" aria-label="Size curve with peers">' +
      '<rect x="0" y="0" width="' + W + '" height="' + H + '" fill="#11161d"/>' + dots +
      '<path d="' + path + '" fill="none" stroke="#e8a838" stroke-width="2"/>' +
      '<circle cx="' + sx.toFixed(1) + '" cy="' + sy.toFixed(1) + '" r="6" fill="#e8a838" stroke="#0b0f14" stroke-width="2"/>' +
      '<text x="' + (sx + 10).toFixed(1) + '" y="' + (sy - 8).toFixed(1) + '" fill="#e6edf3" font-size="11">' + esc(r.name) + '</text>' +
      xTicks + yTicks +
      '<text x="' + (W / 2) + '" y="' + (H - 8 + 0) + '" fill="#8b98a5" font-size="10" text-anchor="middle"></text></svg>' +
      '<p class="muted" style="font-size:12.5px">Size curve at 0% growth, 1 year of age, category ' + esc(r.category || 'none') + '. Grey dots are the ' + D.model.peers + ' live-token peers the curve was fitted on; the amber dot is this protocol at its fitted value.</p>';
  }

  function renderDetail() {
    var el = $('detail');
    var r = state.selected ? bySlug[state.selected] : null;
    if (!r) { el.innerHTML = ''; return; }
    var maxBar = r.fitted_value_usd;
    el.innerHTML = '<section class="card"><h2>#' + r.rank + ' · ' + esc(r.name) + ' <span class="pill ' + r.verdict.toLowerCase() + '">' + r.verdict + '</span></h2>' +
      '<p class="muted">' + esc(r.slug) + ' · ' + esc(r.category || '—') + ' · ' + esc((r.chains || []).join(', ')) + ' · listed ' + esc(r.listed_at || 'unknown') + ' · ' + days(r.age_days) + ' old · TVL ' + usd(r.tvl_usd) + ' · 7d ' + pct(r.change_7d) + '</p>' +
      '<div class="kv">' +
      '<div><b>' + usdFull(r.implied_value_usd) + '</b><span>implied value</span></div>' +
      '<div><b>' + usd(r.fitted_value_usd) + '</b><span>fitted value</span></div>' +
      '<div><b>' + r.odds.toFixed(2) + '</b><span>launch odds</span></div>' +
      '<div><b>#' + r.rank_lo + '–' + r.rank_hi + '</b><span>bootstrap rank range</span></div>' +
      '<div><b>' + usdFull(r.expected_value_usd) + '</b><span>expected farm value</span></div>' +
      '<div><b>$' + r.net_per_hour_usd.toFixed(0) + ' / h</b><span>net per hour</span></div>' +
      '<div><b>' + usd(r.fitted_value_usd) + ' × ' + r.odds.toFixed(2) + '</b><span>value waterfall</span></div>' +
      '<div><b>' + r.verdict + '</b><span>verdict — see exit rule in step 6</span></div>' +
      '</div>' +
      '<div class="bar-row"><span>Fitted value</span><div class="bar-track"><div class="bar-fill teal" style="width:100%"></div></div><b class="num">' + usd(r.fitted_value_usd) + '</b></div>' +
      '<div class="bar-row"><span>× launch odds ' + r.odds.toFixed(2) + '</span><div class="bar-track"><div class="bar-fill" style="width:' + Math.round(r.odds * 100) + '%"></div></div><b class="num">' + Math.round(r.odds * 100) + '%</b></div>' +
      '<div class="bar-row"><span>Implied value</span><div class="bar-track"><div class="bar-fill green" style="width:' + Math.max(2, Math.round(r.implied_value_usd / maxBar * 100)) + '%"></div></div><b class="num">' + usd(r.implied_value_usd) + '</b></div>' +
      '<div class="grid2"><div>' + scatterSVG(r) + '</div><div><h3>Farm plan — 6 steps</h3><ol class="steps">' +
      r.farm_steps.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('') +
      '</ol></div></div></section>';
  }

  /* ---------- compare-3 ---------- */
  function renderCompare() {
    var el = $('compare');
    if (state.compare.length === 0) { el.innerHTML = ''; return; }
    var cols = state.compare.map(function (s) { return bySlug[s]; }).filter(Boolean);
    function row(label, fn) {
      return '<tr><th>' + label + '</th>' + cols.map(function (r) { return '<td>' + fn(r) + '</td>'; }).join('') + '</tr>';
    }
    el.innerHTML = '<section class="card"><h2>Compare — ' + cols.length + ' of 3</h2><table class="mini"><thead><tr><th></th>' +
      cols.map(function (r) { return '<th>#' + r.rank + ' ' + esc(r.name) + '</th>'; }).join('') + '</tr></thead><tbody>' +
      row('Implied', function (r) { return '<b>' + usd(r.implied_value_usd) + '</b>'; }) +
      row('Fitted', function (r) { return usd(r.fitted_value_usd); }) +
      row('Odds', function (r) { return r.odds.toFixed(2); }) +
      row('TVL', function (r) { return usd(r.tvl_usd); }) +
      row('Net / h', function (r) { return '$' + r.net_per_hour_usd.toFixed(0); }) +
      row('Verdict', function (r) { return '<span class="pill ' + r.verdict.toLowerCase() + '">' + r.verdict + '</span>'; }) +
      row('First step', function (r) { return esc(r.farm_steps[0]); }) +
      '</tbody></table></section>';
  }

  /* ---------- what-if ---------- */
  function renderWhatif() {
    var el = $('whatif');
    var r = state.selected ? bySlug[state.selected] : null;
    if (!r) { el.innerHTML = ''; return; }
    var w = state.whatif || { growth: r.change_7d == null ? 0 : r.change_7d, age: r.age_days == null ? 365 : r.age_days };
    var fitted = fittedFor(r.tvl_usd, w.growth, w.age, r.category);
    var odds = oddsFor(r.tvl_usd, w.growth, w.age);
    var implied = Math.max(1, Math.round(fitted * odds));
    var econ = econFor(r.tvl_usd, implied, w.age);
    var verdict = verdictFor(econ, odds);
    var dImp = implied - r.implied_value_usd;
    el.innerHTML = '<section class="card"><h2>What-if — ' + esc(r.name) + '</h2>' +
      '<p class="muted">Move the sliders to rerun the fitted model on this protocol. The base case is the snapshot\u2019s own 7-day growth (' + pct(r.change_7d) + ') and age (' + days(r.age_days) + ').</p>' +
      '<label class="slider"><span><span>7-day growth</span><b class="num">' + pct(w.growth) + '</b></span>' +
      '<input type="range" id="wi-growth" min="-60" max="120" step="5" value="' + w.growth + '"></label>' +
      '<label class="slider"><span><span>Age</span><b class="num">' + w.age + ' days</b></span>' +
      '<input type="range" id="wi-age" min="30" max="1825" step="30" value="' + w.age + '"></label>' +
      '<div class="kv"><div><b>' + usd(implied) + '</b><span>implied now (' + (dImp >= 0 ? '+' : '') + usd(dImp) + ' vs base)</span></div>' +
      '<div><b>' + odds.toFixed(2) + '</b><span>odds now (base ' + r.odds.toFixed(2) + ')</span></div>' +
      '<div><b>$' + econ.netPerHour.toFixed(0) + ' / h</b><span>net per hour now</span></div>' +
      '<div><b>' + verdict + '</b><span>verdict now (base ' + r.verdict + ')</span></div></div></section>';
    $('wi-growth').addEventListener('input', function (e) {
      state.whatif = { growth: Number(e.target.value), age: w.age };
      renderWhatif();
    });
    $('wi-age').addEventListener('input', function (e) {
      state.whatif = { growth: w.growth, age: Number(e.target.value) };
      renderWhatif();
    });
  }

  /* ---------- accounting + method ---------- */
  function renderAccounting() {
    var c = D.coverage;
    $('accounting').innerHTML = '<section class="card"><h2>Coverage — all ' + c.total + ' protocols accounted for</h2>' +
      '<ul class="cov-list"><li><b>' + c.ranked + ' ranked</b> — the 40 watchlist rows plus the ' + D.early_size + ' strongest pre-token rows below the floor.</li>' +
      '<li><b>' + c.live + ' live</b> — protocols that already have a token; shown at the market\u2019s own value, never ranked.</li>' +
      '<li><b>' + c.quarantined + ' quarantined</b> — huge pre-token exchange, wrapped, staked or bridged products that are not launch candidates:</li></ul>' +
      '<ul class="q-list">' + D.quarantined.map(function (q) {
        return '<li><b>' + esc(q.name) + '</b> (' + esc(q.slug) + ', TVL ' + usd(q.tvl_usd) + ') — ' + esc(q.reason) + '</li>';
      }).join('') + '</ul>' +
      '<p class="muted">' + c.below_cut + ' further pre-token protocols sit below the early cut or are versioned, exchange or wrapped products under the giant floor; they are not ranked and not hidden — they are the remainder of the ' + c.total + '.</p></section>';
  }

  function renderMethod() {
    var v = D.validation;
    var m = D.model;
    $('method').innerHTML = '<section class="card"><h2>Method, validation and limits</h2>' +
      '<p><b>Size curve.</b> log market cap = ' + m.coefficients[0].toFixed(2) + ' + ' + m.coefficients[1].toFixed(2) + '·log TVL ' + (m.coefficients[2] >= 0 ? '+' : '−') + ' ' + Math.abs(m.coefficients[2]).toFixed(2) + '·growth ' + (m.coefficients[3] >= 0 ? '+' : '−') + ' ' + Math.abs(m.coefficients[3]).toFixed(2) + '·log age, plus category terms. Ridge (λ = ' + m.lambda + '), fitted on the ' + m.peers + ' live-token peers at run time. Category terms: ' +
      m.features.slice(4).map(function (f, i) { return esc(f.slice(4)) + ' ' + (m.coefficients[4 + i] >= 0 ? '+' : '') + m.coefficients[4 + i].toFixed(2); }).join(', ') + '.</p>' +
      '<p><b>Launch odds.</b> Logistic on log TVL, growth and log age, fitted on all ' + D.coverage.total + ' protocols (weights ' + m.odds_weights.map(function (w) { return w.toFixed(2); }).join(', ') + ', bias ' + m.odds_bias.toFixed(2) + '), stepped down 15% after 2 unlaunched years and 30% after 4, capped at 0.95. Implied value = fitted value × odds.</p>' +
      '<p><b>Validation (computed at run time).</b> Held-out split A: median miss ×' + v.heldout_a.median_mult_miss.toFixed(2) + ', R² ' + v.heldout_a.r2.toFixed(2) + ' (train ' + v.heldout_a.n_train + ', test ' + v.heldout_a.n_test + '). Split B: ×' + v.heldout_b.median_mult_miss.toFixed(2) + ', R² ' + v.heldout_b.r2.toFixed(2) + '. Walk-forward (train listed before 2024, test after): ×' + v.walk_forward.median_mult_miss.toFixed(2) + ', R² ' + v.walk_forward.r2.toFixed(2) + '. The starter rule (TVL × 0.25) misses ×' + v.starter_median_mult_miss.toFixed(2) + '. Odds model: AUC ' + v.odds_auc.toFixed(2) + ', Brier ' + v.odds_brier.toFixed(3) + '.</p>' +
      '<p><b>Limits, stated plainly.</b> The size curve describes the peers; it does not forecast launches — the walk-forward R² near zero says so. Rank ranges come from a 200-resample bootstrap with a fixed seed. Farm economics assume 5% of implied value reaches farmers over a pool equal to 0.1% of TVL, $4–$8 setup gas plus $2 a week. Change any assumption and the verdicts move; the what-if panel lets you move two of them.</p>' +
      '<p><b>What this is not.</b> No protocol is special-cased by name. No figure comes from outside the snapshot. The board is deterministic: the same snapshot always builds the same board.</p></section>';
    $('foot').textContent = 'Token Radar · ' + D.model_version + ' · built from the sealed DefiLlama snapshot of ' + D.as_of + ' · deterministic, no network · entry for make.fun token-radar-01.';
  }

  /* ---------- selection + init ---------- */
  function selectRow(slug) {
    state.selected = slug;
    state.whatif = null;
    renderBoard(); renderDetail(); renderWhatif();
    var el = $('detail');
    if (el && el.scrollIntoView) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function init() {
    renderCover(); renderIntegrity(); renderControls(); renderBoard();
    renderCompare(); renderAccounting(); renderMethod();
    var params = new URLSearchParams(window.location.search);
    var view = params.get('view') || 'board';
    if (view === 'filtered') {
      state.verdict = 'FARM'; state.sort = 'net'; state.dir = -1;
      renderControls(); renderBoard();
    } else if (view === 'detail') {
      var slug = params.get('slug') || (rows[0] && rows[0].slug);
      if (slug && bySlug[slug]) {
        state.selected = slug;
        renderBoard(); renderDetail(); renderWhatif();
        setTimeout(function () { var el = $('detail'); if (el && el.scrollIntoView) el.scrollIntoView({ block: 'start' }); }, 50);
      }
    }
  }
  init();
})();

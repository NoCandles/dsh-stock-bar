/* ==== src/client/30-format.js —— 由 scripts/build-client.mjs 拼接，改这里而不是 lib/client.js ==== */
    /* ---------------- 格式化 ---------------- */

    const nf = (n, d = 2) =>
      n === null || n === undefined || !Number.isFinite(Number(n))
        ? '--'
        : Number(n).toLocaleString('zh-CN', { minimumFractionDigits: d, maximumFractionDigits: d });

    /* 价格小数位：ETF/LOF 最小价位 0.001，一律三位；个股 0.01，两位。
       判 ETF 用代码不用价格 —— 7.681 的 518660 也是 ETF，按价格判会被截成 7.68。 */
    function fmtPrice(v, code) {
      if (v === null || v === undefined || !Number.isFinite(Number(v))) return '--';
      const n = Number(v);
      if (isEtfCode(code)) return nf(n, 3);
      return nf(n, Math.abs(n) < 1 ? 3 : 2);
    }

    function fmtPct(v, sign = true) {
      if (v === null || v === undefined || !Number.isFinite(Number(v))) return '--';
      const n = Number(v);
      return `${sign && n > 0 ? '+' : ''}${nf(n, 2)}%`;
    }

    function fmtSigned(v, d = 2) {
      if (v === null || v === undefined || !Number.isFinite(Number(v))) return '--';
      const n = Number(v);
      return `${n > 0 ? '+' : ''}${nf(n, d)}`;
    }

    function fmtMoney(v) {
      if (v === null || v === undefined || !Number.isFinite(Number(v))) return '--';
      const n = Number(v);
      const a = Math.abs(n);
      const sign = n < 0 ? '-' : '';
      if (a >= 1e8) return `${sign}${nf(a / 1e8, 2)}亿`;
      if (a >= 1e4) return `${sign}${nf(a / 1e4, 2)}万`;
      return `${sign}${nf(a, 2)}`;
    }

    function fmtVol(v) {
      if (v === null || v === undefined || !Number.isFinite(Number(v))) return '--';
      const n = Number(v);
      if (n >= 1e8) return `${nf(n / 1e8, 2)}亿手`;
      if (n >= 1e4) return `${nf(n / 1e4, 2)}万手`;
      return `${nf(n, 0)}手`;
    }

    /* 因子值：宿主给的是原始浮点（97.86519036515 / -4.8780487804878），直接塞进
       因子条会把整行撑出卡片。按单位定性取舍：「分」是 0~100 的分数只留整数，
       「倍」留两位，百分比两位。 */
    function fmtFactorValue(v, unit) {
      if (v === null || v === undefined || !Number.isFinite(Number(v))) return '--';
      const n = Number(v);
      if (unit === '分') return `${nf(n, 0)}分`;
      if (unit === '倍') return `${nf(n, 2)}倍`;
      if (unit === '%') return `${fmtSigned(n, 2)}%`;
      return `${nf(n, 2)}${unit || ''}`;
    }

    /* A 股 ETF 代码：沪 5xxxxx（51x/56x/58x ETF），深 15x/16x/18x（ETF/LOF）。
       与 providers.js 的 isEtfCode 保持同一规则；指数（000/399 开头）天然不匹配。 */
    function isEtfCode(code) {
      const c = String(code || '');
      return /^(5\d{5}|1[568]\d{4})$/.test(c);
    }

    function fmtTime(ts) {
      try {
        return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
      } catch {
        return '';
      }
    }

    /** 「今天 14:32」/「11-17 09:35」：预警历史里要看得出是哪天的触发 */
    function fmtWhen(ts) {
      const t = Number(ts);
      if (!Number.isFinite(t) || t <= 0) return '';
      const d = new Date(t);
      if (Number.isNaN(d.getTime())) return '';
      const now = new Date();
      const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      const sameDay = d.getFullYear() === now.getFullYear()
        && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
      if (sameDay) return `今天 ${hm}`;
      return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${hm}`;
    }

    const dirClass = (v) => (v > 0 ? 'dst-up' : v < 0 ? 'dst-down' : 'dst-flat');

    /**
     * 涨跌停幅度：主板 10%（含 ST/*ST——2026-07-06 新规取消 5% 单档），
     * 创业板/科创板 20%，北交所 30%。
     */
    function limitPctOf(code, name) {
      const c = String(code || '');
      const n = String(name || '');
      // 双创类（创业板/科创板股票与其 ETF）±20%：代码兜不住的 ETF（159xxx 创业板 ETF 等）按名字认
      if (/创业|科创/.test(n)) return 20;
      if (/^(30[0-9]|301|302)/.test(c)) return 20;
      if (/^68[89]/.test(c)) return 20;
      if (/^58[89]/.test(c)) return 20;
      if (/^(43|83|87|88|92)/.test(c)) return 30;
      return 10;
    }

    /**
     * 是否涨停/跌停。判定用「现价是否触到涨跌停价」而不是「涨幅是否达到幅度」，
     * 因为昨收四舍五入后，9.98% 也可能已经是涨停了。
     * @returns {'up'|'down'|null}
     */
    function limitState(pos) {
      const q = pos && pos.quote;
      if (!q || q.price == null || q.prevClose == null || !q.prevClose) return null;
      const pct = limitPctOf(pos.code, pos.name);
      const up = Math.round(q.prevClose * (1 + pct / 100) * 100) / 100;
      const down = Math.round(q.prevClose * (1 - pct / 100) * 100) / 100;
      if (Math.abs(q.price - up) < 0.005) return 'up';
      if (Math.abs(q.price - down) < 0.005) return 'down';
      return null;
    }

    const LIMIT_TEXT = { up: '涨停', down: '跌停' };

    /**
     * 涨跌停带：{ pct, up, down }，买卖边价按昨收四舍五入到「最小价位」。
     * 指数（无涨跌停）、港美股（无涨跌停）返回 null —— 否则 limitPctOf 会给它们算成 10%，
     * 图上凭空多出两条假线。
     */
    function limitBandOf(code, name, symbol, prev) {
      const p = Number(prev);
      if (!(p > 0)) return null;
      const sym = String(symbol || '');
      if (/^hk/i.test(sym) || /^us/i.test(sym)) return null;
      if (/^(sh000|sz399)/i.test(sym)) return null;
      const pct = limitPctOf(code, name);
      // ETF/LOF 的最小价位是 0.001（0.603 的涨停是 0.663，不是 0.66），个股/主板是 0.01。
      // 用代码判而不是用价格判：0.98 的个股涨停是 1.08（两位），0.98 的 ETF 才是三位。
      const tick = /^(15|16|18|5\d)\d{4}$/.test(String(code || '')) ? 1000 : 100;
      return {
        pct,
        up: Math.round(p * (1 + pct / 100) * tick) / tick,
        down: Math.round(p * (1 - pct / 100) * tick) / tick,
      };
    }

    const CURRENCY_SIGN = { CNY: '¥', HKD: 'HK$', USD: '$' };

    /* ---------------- HTTP ---------------- */

    /**
     * 宿主接口没起来的特征状态码。
     * DSH 对未注册的路由会走鉴权兜底，回 401 —— 这不代表"没登录"，
     * 而是"这个接口当前不存在"，最常见的原因就是宿主半边是旧版本。
     */
    const STALE_HOST_HINT =
      '插件宿主未加载（改了宿主代码后需要重启 DSH，仅刷新页面不够）';

    async function api(path, options) {
      let res;
      try {
        res = await fetch(`${API}${path}`, {
          redirect: 'error',
          headers: { 'Content-Type': 'application/json' },
          ...options,
        });
      } catch (err) {
        throw new Error('连不上插件宿主（DSH 的本地服务没响应）');
      }
      if (res.status === 401 || res.status === 403) {
        const stale = new Error(STALE_HOST_HINT);
        stale.code = 'STALE_HOST';
        throw stale;
      }
      if (!res.ok) throw new Error(`宿主返回 HTTP ${res.status}`);
      const data = await res.json();
      if (data && data.ok === false) throw new Error(data.error || '请求失败');
      return data;
    }

    const post = (path, body) =>
      api(path, { method: 'POST', body: JSON.stringify(body || {}) });


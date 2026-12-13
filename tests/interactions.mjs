// Interactions of the Programme Budget Results Dashboard.
// The same steps run against the live site (scripts/capture-live-interactions.mjs)
// and inside the archive (tests/replay.mjs). The replay test requires the same
// result counts and labels as the live run.
//
// `target` is a Playwright Page or Frame that shows the dashboard.
// `full` runs every option of every filter; otherwise the first two options.

export async function resultCount(target) {
  // The counter reads e.g. "838 Result(s) Displayed", "838个结果" or "838 النتيجة".
  return target.evaluate(() => {
    const leaf = [...document.querySelectorAll("body *")].find(
      (e) => e.children.length === 0 && /^\s*\d+\s*\S*.*(Result|résultat|Resultado|результат|结果|النتيجة)/i.test(e.textContent),
    );
    return leaf ? Number(leaf.textContent.match(/\d+/)[0]) : null;
  });
}

async function settle(target) {
  await target.waitForTimeout(400);
}

async function clear(target) {
  // The clear control is the only element with the "bx-reset" icon class or the CLEAR label.
  await target.evaluate(() => {
    const el = [...document.querySelectorAll("button, a")].find((e) => /^\s*clear\s*$/i.test(e.innerText) || e.querySelector(".bx-reset"));
    if (!el) throw new Error("Clear control not found");
    el.click();
  });
  await settle(target);
}

async function images(target) {
  return target.evaluate(() => {
    const visible = [...document.images].filter((i) => i.src.includes("/static/media/"));
    return { figures: visible.length, loaded: visible.filter((i) => i.complete && i.naturalWidth > 0).length };
  });
}

export async function exercise(target, { full = false, log = () => {} } = {}) {
  const evidence = [];
  const record = async (step, extra = {}) => {
    // Read the count until two reads 300 ms apart agree (the list re-renders after a filter).
    let count = await resultCount(target);
    for (let i = 0; i < 20; i++) {
      await target.waitForTimeout(300);
      const again = await resultCount(target);
      if (again === count) break;
      count = again;
    }
    const item = { step, count, ...extra };
    evidence.push(item);
    log(JSON.stringify(item));
  };
  await target.locator("a.custom-dropdown").first().waitFor({ timeout: 60000 });
  await record("initial", await images(target));

  // Filters 1-4 (entity, priority, beneficiary, budget section) work alone.
  // Filter 5 (subprogramme) is active only after a budget section is chosen,
  // and then lists the subprogrammes of that section.
  const dropdowns = target.locator("a.custom-dropdown");
  const pick = async (d, i) => {
    await dropdowns.nth(d).click();
    await settle(target);
    const visible = dropdowns.nth(d).locator("xpath=..").locator(".dropdown-item:visible");
    const n = await visible.count();
    if (i >= n) {
      await target.locator("body").press("Escape");
      return { n, text: null };
    }
    const text = (await visible.nth(i).innerText()).trim();
    await visible.nth(i).click();
    await settle(target);
    return { n, text };
  };
  const labels = [];
  for (let d = 0; d < (await dropdowns.count()); d++) labels.push((await dropdowns.nth(d).innerText()).trim());
  for (let d = 0; d < 4; d++) {
    for (let i = 0; ; i++) {
      if (!full && i >= 2) break;
      const { n, text } = await pick(d, i);
      if (text === null) break;
      await record(`filter ${labels[d]} = ${text}`, { options: n, selected: (await dropdowns.nth(d).innerText()).trim() });
      if (d === 3) {
        for (let j = 0; ; j++) {
          if (!full && j >= 1) break;
          const sub = await pick(4, j);
          if (sub.text === null) break;
          await record(`filter ${labels[d]} = ${text} / ${labels[4]} = ${sub.text}`, { options: sub.n });
          if (j + 1 < sub.n) {
            // Choose the section again: the subprogramme list stays for that section.
            await clear(target);
            await pick(d, i);
          }
        }
      }
      await clear(target);
    }
  }

  const boxes = target.locator("input.customCheckbox");
  for (let b = 0; b < (await boxes.count()); b++) {
    await boxes.nth(b).click();
    await settle(target);
    await record(`year toggle ${b + 1} off`);
    await boxes.nth(b).click();
    await settle(target);
    await record(`year toggle ${b + 1} on`);
  }

  const category = target.locator("input.react-autosuggest__input");
  if (await category.count()) {
    await category.fill("a");
    await settle(target);
    const suggestions = target.locator(".react-autosuggest__suggestion");
    const n = await suggestions.count();
    if (n > 0) {
      const text = (await suggestions.first().innerText()).trim();
      await category.press("ArrowDown");
      await category.press("Enter");
      await settle(target);
      await record(`result category = ${text}`, { suggestions: n });
    } else {
      await record("result category typed 'a'", { suggestions: 0 });
    }
    await clear(target);
  }

  // Map: zoom in and out, and click three countries with the mouse.
  // The map reacts to real pointer events only, so the test marks the
  // elements and clicks them through Playwright (this also works in a frame).
  await target.evaluate(() => {
    const map = [...document.querySelectorAll("svg")].sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width)[0];
    map.setAttribute("data-archive-test", "map");
    const leaves = [...document.querySelectorAll("body *")].filter((e) => e.children.length === 0);
    // The zoom controls are SVG groups with role="button" and a "+" or "-" text.
    const button = (label) => leaves.find((e) => e.textContent.trim() === label && e.closest('g[role="button"]'))?.closest('g[role="button"]');
    button("+").setAttribute("data-archive-test", "zoom-in");
    button("-").setAttribute("data-archive-test", "zoom-out");
  });
  // The zoom animates; wait for it to end, then read the scale of the map layer.
  const zoomScale = async () => {
    await target.waitForTimeout(1500);
    return target.evaluate(() => {
      const map = document.querySelector('[data-archive-test="map"]');
      const scales = [...map.querySelectorAll("[transform]")].map((e) => Number((e.getAttribute("transform").match(/scale\(([\d.]+)/) || [])[1] || 1));
      return Math.round(Math.max(...scales) * 100) / 100;
    });
  };
  await target.locator('[data-archive-test="zoom-in"]').click();
  await record("map zoom in", { scale: await zoomScale() });
  await target.locator('[data-archive-test="zoom-out"]').click();
  await record("map zoom out", { scale: await zoomScale() });
  // Click the three largest country shapes at their centres. A fixed point on
  // the map is not used: the archive frame has a different size, so a point can
  // fall on a neighbouring country.
  await target.evaluate(() => {
    const map = document.querySelector('[data-archive-test="map"]');
    const width = Math.max(...[...map.querySelectorAll("path")].map((p) => p.getBBox().width));
    const shapes = [...map.querySelectorAll("path")].map((p) => ({ p, b: p.getBBox() })).filter((x) => x.b.width < width * 0.5).sort((x, y) => y.b.width * y.b.height - x.b.width * x.b.height);
    shapes.slice(0, 3).forEach(({ p }, i) => p.setAttribute("data-archive-country", String(i + 1)));
  });
  for (const n of [1, 2, 3]) {
    await target.locator(`[data-archive-country="${n}"]`).click({ force: true });
    await settle(target);
    await record(`map click on largest country ${n}`);
    await clear(target);
  }
  return evidence;
}

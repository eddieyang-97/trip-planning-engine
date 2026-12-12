import {randomUUID} from 'node:crypto';
import {test, expect} from './fixture.mjs';
import {openDisclosure} from './navigation.mjs';

for (const mobile of [false, true]) {
  test(`${mobile ? 'Touch' : 'Mouse'} reorders trips and keeps the selected itinerary`, async ({browser, app}) => {
    const context = await browser.newContext({
      hasTouch:mobile, viewport:mobile ? {width:390,height:844} : {width:1280,height:900},
    });
    try {
      await context.route('**/*',route=>new URL(route.request().url()).origin===app.origin?route.continue():route.abort());
      const page = await context.newPage();
      const first = app.tripId;
      const {tripId: second} = await app.call('create_trip', {
        name:'Another fictional trip',destination:'Fictional city',startDate:'2027-02-01',endDate:'2027-02-03',adults:2,
      });
      const list = () => app.core.callFromWeb('list_trips',{},app.owner);
      const expectOrder = (ids) => expect.poll(() => page.locator('.trip-list-entry')
        .evaluateAll(entries => entries.map(entry => entry.dataset.tripId))).toEqual(ids);
      const status = page.locator('#trip-order-status');
      const open = async () => {
        await page.locator('#local-token').fill(app.ownerToken);
        await page.locator('#local-login button').click();
        await expect(page.locator('#trip-title')).toHaveText('Sharing browser fixture — fictional');
        await openDisclosure(page,'trip-switcher');
      };
      const firstGrip = page.getByRole('button',{name:'Reorder Sharing browser fixture — fictional'});
      await page.goto(`${app.origin}/itinerary?trip=${first}`);
      await open();
      await expectOrder([first,second]);

      const grip = await page.getByRole('button',{name:'Reorder Another fictional trip'}).boundingBox();
      const anchor = await page.locator('.trip-list-entry').first().boundingBox();
      const from = {x:Math.round(grip.x+grip.width/2),y:Math.round(grip.y+grip.height/2)};
      const to = {x:Math.round(anchor.x+anchor.width/2),y:Math.round(anchor.y+anchor.height/4)};
      if (mobile) {
        const touch = await context.newCDPSession(page);
        await touch.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[from]});
        await touch.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[to]});
        await touch.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
      } else {
        await page.mouse.move(from.x,from.y);await page.mouse.down();
        await page.mouse.move(to.x,to.y,{steps:8});await page.mouse.up();
      }
      await expect(status).toHaveText('Trip order saved.');
      await expectOrder([second,first]);
      await expect(page.locator(`[data-trip-id="${first}"] .trip-choice`)).toHaveAttribute('aria-current','page');
      await page.reload();await open();await expectOrder([second,first]);

      const snapshot = await list();
      await app.core.call('move_trip',{
        movedTripId:first,anchorTripId:second,placement:'before',expectedOrderRevision:snapshot.orderRevision,idempotencyKey:randomUUID(),
      },{userId:app.owner,clientId:'fixture-seed-only'});
      await firstGrip.press('ArrowUp');
      await expect(status).toHaveText('Your trip order changed. Review the current order and try again.');
      await expectOrder([first,second]);
      await firstGrip.press('Enter');
      await page.getByRole('button',{name:'Move Sharing browser fixture — fictional later'}).click();
      await expect(status).toHaveText('Trip order saved.');
      await expectOrder([second,first]);
      expect((await list()).trips.map(trip=>trip.id)).toEqual([second,first]);
      await app.core.call('move_trip',{
        movedTripId:first,anchorTripId:second,placement:'before',expectedOrderRevision:(await list()).orderRevision,idempotencyKey:randomUUID(),
      },{userId:app.owner,clientId:'fixture-seed-only'});
      if (mobile) await openDisclosure(page,'plan-more');
      await page.locator('#refresh').click();
      await expectOrder([first,second]);
      expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
    } finally {
      await context.close();
    }
  });
}

test('trip discovery restarts after an archive shifts the 50-trip page boundary', async ({page, context, app}) => {
  await context.route('**/*', route => new URL(route.request().url()).origin === app.origin ? route.continue() : route.abort());
  const before = await app.core.callFromWeb('get_itinerary',{tripId:app.tripId},app.owner);
  const ids = Array.from({length:51}, () => randomUUID());
  await app.db.query(`insert into trips(id,owner_id,payload,created_at)
    select id,$2,$3::jsonb || jsonb_build_object('name','Fixture trip ' || n),now()+n*interval '1 second'
    from unnest($1::uuid[]) with ordinality as fixtures(id,n)`,[ids,app.owner,JSON.stringify(before.trip.payload)]);

  const pages = [];
  await page.route('**/itinerary-api/list_trips', async route => {
    const {offset} = route.request().postDataJSON();
    const response = await route.fetch();
    const {orderRevision,pageToken} = await response.json();
    pages.push({offset,orderRevision,pageToken});
    if (pages.length === 1) await app.call('archive_trip',{tripId:ids[0],expectedRevision:1});
    await route.fulfill({response});
  });
  await page.goto(`${app.origin}/itinerary?trip=${app.tripId}`);
  await page.locator('#local-token').fill(app.ownerToken);
  await page.locator('#local-login button').click();
  await expect(page.locator('#trip-title')).toHaveText('Sharing browser fixture — fictional');
  await expect.poll(() => page.locator('.trip-list-entry').evaluateAll(entries => entries.map(entry => entry.dataset.tripId)))
    .toEqual([app.tripId,...ids.slice(1)]);
  expect(pages.map(page => page.offset)).toEqual([0,50,0,50]);
  expect(pages.map(page => page.orderRevision)).toEqual([0,0,0,0]);
  expect(pages[0].pageToken).not.toEqual(pages[1].pageToken);
  expect(pages.slice(1).map(page => page.pageToken)).toEqual(Array(3).fill(pages[1].pageToken));
});

test('an open trip page keeps loading filters after the backend drops ordering metadata', async ({page, context, app}) => {
  await context.route('**/*', route => new URL(route.request().url()).origin === app.origin ? route.continue() : route.abort());
  const fixture = {destination:'Fictional city',startDate:'2027-02-01',endDate:'2027-02-03',adults:2};
  await app.call('create_trip',{...fixture,name:'Second active fixture'});
  const {tripId:archived} = await app.call('create_trip',{...fixture,name:'Archived fixture'});
  await app.call('archive_trip',{tripId:archived,expectedRevision:1});
  const second = await app.core.callFromWeb('list_trips',{},app.owner);
  await app.call('move_trip',{movedTripId:second.trips[1].id,anchorTripId:app.tripId,placement:'before',expectedOrderRevision:0});

  await page.goto(`${app.origin}/itinerary?trip=${app.tripId}`);
  await page.locator('#local-token').fill(app.ownerToken);
  await page.locator('#local-login button').click();
  await expect(page.locator('#trip-title')).toHaveText('Sharing browser fixture — fictional');
  await expect(page.locator('.trip-grip')).toHaveCount(2);
  await openDisclosure(page,'trip-switcher');

  let legacy = true;
  await page.route('**/itinerary-api/list_trips', async route => {
    const response = await route.fetch();
    const {trips} = await response.json();
    // Simulate the response shapes of a rolled-back backend and invalid metadata.
    await route.fulfill({response,json:legacy?{trips}:{trips,orderRevision:-1}});
  });
  await page.locator('#trip-filter').selectOption('archived');
  await expect(page.locator('#trip-title')).toHaveText('Archived fixture');
  await expect(page.locator('.trip-list-entry')).toHaveCount(1);
  await expect(page.locator('.trip-choice')).toContainText('Archived fixture');

  legacy = false;
  await page.locator('#trip-filter').selectOption('active');
  await expect(page.locator('.trip-list-entry')).toHaveCount(2);
  await expect(page.locator('.trip-choice').first()).toContainText('Second active fixture');
  await expect(page.locator('.trip-grip')).toHaveCount(0);
});

test('a late Refresh cannot replace the trip list loaded after creation', async ({page, context, app}) => {
  await page.setViewportSize({width:1280,height:900});
  await context.route('**/*', route => new URL(route.request().url()).origin === app.origin ? route.continue() : route.abort());
  await page.goto(`${app.origin}/itinerary?trip=${app.tripId}`);
  await page.locator('#local-token').fill(app.ownerToken);
  await page.locator('#local-login button').click();
  await expect(page.locator('#trip-title')).toHaveText('Sharing browser fixture — fictional');

  // Signal after the browser has parsed the held response and run its awaiting code.
  await page.evaluate(() => {
    const readJson = Response.prototype.json;
    Response.prototype.json = async function () {
      const result = await readJson.call(this);
      if (this.headers.has('x-fixture-held-list')) {
        requestAnimationFrame(() => {document.documentElement.dataset.heldListRead = 'true';});
      }
      return result;
    };
  });
  let hold, release;
  const held = new Promise(resolve => {hold = resolve;});
  const canReply = new Promise(resolve => {release = resolve;});
  await page.route('**/itinerary-api/list_trips', async route => {
    const response = await route.fetch();
    hold(await response.json());
    await canReply;
    await route.fulfill({response,headers:{...response.headers(),'x-fixture-held-list':'true'}});
  },{times:1});

  const list = page.locator('.trip-choice');
  const newName = 'Created during a sidebar refresh';
  try {
    await page.locator('#refresh').click();
    const old = await held;
    expect(old.trips.map(trip => trip.id)).toEqual([app.tripId]);

    await page.locator('#new-trip').click();
    const dialog = page.locator('#trip-dialog');
    await dialog.getByLabel('Trip name',{exact:true}).fill(newName);
    await dialog.getByLabel('Destination',{exact:true}).fill('Fictional coast');
    await dialog.getByLabel('Start date',{exact:true}).fill('2027-03-01');
    await dialog.getByLabel('End date',{exact:true}).fill('2027-03-02');
    await dialog.getByRole('button',{name:'Create trip',exact:true}).click();
    await expect(dialog).toBeHidden();
    await expect(list).toHaveCount(2);
    await expect(list.last()).toContainText(newName);
    const saved = await app.core.callFromWeb('list_trips',{},app.owner);
    expect(saved.orderRevision).toBe(old.orderRevision);
    expect(saved.trips.map(trip => trip.payload.name)).toEqual(['Sharing browser fixture — fictional',newName]);
  } finally {
    release();
  }

  await expect(page.locator('html')).toHaveAttribute('data-held-list-read','true');
  await expect(list).toHaveCount(2);
  await expect(list.last()).toContainText(newName);
  await expect(list.last()).toHaveAttribute('aria-current','page');
  await expect(page.locator('#trip-title')).toHaveText(newName);
});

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

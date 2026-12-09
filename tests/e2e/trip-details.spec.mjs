import {test,expect} from './fixture.mjs';
import {openDisclosure} from './navigation.mjs';

async function signIn(page,app,token=app.ownerToken){
  await page.goto(`${app.origin}/itinerary?trip=${app.tripId}&view=details`);
  await page.locator('#local-token').fill(token);
  await page.locator('#local-login button').click();
  await expect(page.locator('#trip-title')).toHaveText('Sharing browser fixture — fictional');
}

async function openEditor(page,width){
  await openDisclosure(page,width>700?'trip-actions':'plan-more');
  await page.getByRole('button',{name:'Edit trip details'}).click();
  return page.getByRole('dialog',{name:'Edit trip details'});
}

test('older itinerary markup works with the trip details script',async({page,context,app})=>{
  await context.route('**/*',route=>new URL(route.request().url()).origin===app.origin?route.continue():route.abort());
  await page.route(url=>url.pathname==='/itinerary',async route=>{
    const response=await route.fetch();
    const body=(await response.text()).replace(/<button id="edit-trip-details"[^>]*>.*?<\/button>/,'')
      .replace(/<dialog id="trip-details-dialog"[\s\S]*?<\/dialog>/,'');
    await route.fulfill({response,body});
  },{times:1});
  await signIn(page,app);
  await expect(page.locator('#edit-trip-details,#trip-details-dialog')).toHaveCount(0);
  await expect(page.locator('#trip-meta button')).toHaveCount(0);
});

test('new itinerary markup allows a pre-date form to submit',async({page,context,app})=>{
  await context.route('**/*',route=>new URL(route.request().url()).origin===app.origin?route.continue():route.abort());
  await page.route('**/assets/itinerary.js',route=>route.abort());
  await page.goto(app.origin+'/itinerary');

  // Exercise native form submission with only the fields the previous bundle initialized.
  const form=page.locator('#trip-details-form');
  await form.evaluate(form=>{
    form.closest('dialog').showModal();
    form.addEventListener('submit',event=>{
      event.preventDefault();
      form.dataset.submitted='true';
    });
  });
  await form.getByLabel('Trip name').fill('Updated mountain trip');
  await form.getByLabel('Display destination').fill('Alpine valley');
  await form.getByLabel('Planned adults').fill('3');
  await expect(form.locator('#trip-details-dates')).toBeHidden();
  await expect(form.locator('#trip-details-start')).toBeDisabled();
  await expect(form.locator('#trip-details-end')).toBeDisabled();
  await form.getByRole('button',{name:'Save changes'}).click();
  await expect(form).toHaveAttribute('data-submitted','true');
});

test('archived trip details and party size can be updated in place on a phone',async({page,context,app})=>{
  await page.setViewportSize({width:390,height:844});
  await context.route('**/*',route=>new URL(route.request().url()).origin===app.origin?route.continue():route.abort());
  const plan=()=>app.core.callFromWeb('get_itinerary',{tripId:app.tripId},app.owner);
  await app.call('create_stay_decision',{tripId:app.tripId,title:'Original two-adult stay',criteria:{
    checkIn:'2027-01-01',checkOut:'2027-01-02',adults:2,currency:'CHF',maximumTotalMinor:null,minimumSleepingPlaces:null,
  }});
  await app.call('archive_trip',{tripId:app.tripId,expectedRevision:(await plan()).trip.lifecycle_revision});
  await signIn(page,app);
  const url=page.url(),before=await plan();
  let dialog=await openEditor(page,390);
  await expect(dialog.getByLabel('Trip name')).toHaveValue(before.trip.payload.name);
  await dialog.getByLabel('Trip name').fill('Discard this draft');
  await dialog.getByRole('button',{name:'Cancel'}).click();
  expect((await plan()).trip).toEqual(before.trip);

  await page.getByRole('button',{name:'2 adults. Edit adult count'}).click();
  dialog=page.getByRole('dialog',{name:'Edit trip details'});
  await expect(dialog.getByLabel('Planned adults')).toBeFocused();
  await dialog.getByLabel('Trip name').fill('  Updated mountain trip  ');
  await dialog.getByLabel('Display destination').fill('  Alpine valley  ');
  await expect(dialog.getByLabel('Planned adults')).toHaveValue('2');
  await dialog.getByLabel('Planned adults').fill('3');
  await dialog.getByRole('button',{name:'Save changes'}).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('#trip-title')).toHaveText('Updated mountain trip');
  await expect(page.locator('#trip-destination')).toHaveText('Alpine valley');
  await expect(page.locator('#trip-meta')).toContainText('3 adults');
  await expect(page.locator('#trip-archived')).toBeVisible();
  await expect(page).toHaveURL(url);
  await openDisclosure(page,'trip-switcher');
  await expect(page.locator('.trip-choice.active')).toContainText('Updated mountain trip');
  await expect(page.locator('.trip-choice.active')).toContainText('Alpine valley');
  const after=await plan();
  expect(after.items).toEqual(before.items);
  expect(after.trip.payload.adults).toBe(3);
  expect(after.trip.archived_at).toEqual(before.trip.archived_at);
  expect(after.trip.lifecycle_revision).toBe(before.trip.lifecycle_revision+1);

  dialog=await openEditor(page,390);
  await expect(dialog.getByLabel('Trip name')).toHaveValue('Updated mountain trip');
  await expect(dialog.getByLabel('Display destination')).toHaveValue('Alpine valley');
  await expect(dialog.getByLabel('Planned adults')).toHaveValue('3');
  await dialog.getByRole('button',{name:'Save changes'}).click();
  await expect(dialog).toBeHidden();
  expect((await plan()).trip.lifecycle_revision).toBe(after.trip.lifecycle_revision);

  await openDisclosure(page,'research-panel');
  const stay=page.locator('#stay-research');
  await stay.locator('summary').first().click();
  await expect(stay).toContainText('This comparison covers 2 adult(s), and the trip has 3.');
  await stay.getByRole('button',{name:'New lodging comparison'}).click();
  const create=page.locator('#stay-decision-dialog');
  await expect(create.getByLabel('Adult travelers')).toHaveValue('3');
  await create.getByRole('button',{name:'Create lodging comparison'}).click();
  await expect(create).toBeHidden();
  expect((await plan()).stayResearch.decisions.map(decision=>decision.partySize.matchesTrip)).toEqual([true,false]);
});

test('trip details reject a stale desktop draft and retry a lost response without replaying the edit',async({page,context,app})=>{
  await page.setViewportSize({width:1280,height:900});
  await context.route('**/*',route=>new URL(route.request().url()).origin===app.origin?route.continue():route.abort());
  await signIn(page,app);
  const plan=()=>app.core.callFromWeb('get_itinerary',{tripId:app.tripId},app.owner);
  const change=async(name,destination,adults,dates)=>
    app.call('update_trip',{tripId:app.tripId,expectedRevision:(await plan()).trip.lifecycle_revision,name,destination,adults,...dates});
  const viewer=await context.newPage();
  await signIn(viewer,app,app.viewerToken);
  await expect(viewer.locator('#edit-trip-details')).toBeHidden();
  await expect(viewer.locator('#trip-meta button')).toHaveCount(0);
  await viewer.close();

  const before=await plan();
  await expect(page.getByText('Your next chapter',{exact:true})).toHaveCount(0);
  await change('Name from another session','Original display destination',3,{endDate:'2027-01-04'});
  // Discussion advances this tab's lifecycle clock without reloading its labels.
  await page.locator('#trip-discussion').click();
  await page.locator('#comment-body').fill('Advance the lifecycle revision in this tab.');
  await page.locator('#comment-form button[type="submit"]').click();
  await expect(page.getByText('Advance the lifecycle revision in this tab.',{exact:true})).toBeVisible();
  await page.locator('#discussion-close').click();
  await page.getByRole('button',{name:/Edit trip dates/}).click();
  const dialog=page.getByRole('dialog',{name:'Edit trip details'});
  const startDate=dialog.getByLabel('Start date'),endDate=dialog.getByLabel('End date');
  await expect(startDate).toBeFocused();
  await expect(startDate).toBeEnabled();
  await expect(endDate).toBeEnabled();
  await expect(startDate).toHaveValue('2027-01-01');
  await expect(endDate).toHaveValue('2027-01-02');
  const name=dialog.getByLabel('Trip name'),destination=dialog.getByLabel('Display destination');
  const save=dialog.getByRole('button',{name:'Save changes'});
  await startDate.fill('2027-01-03');
  await save.click();
  await expect(dialog.getByRole('alert')).toHaveText('End date must be on or after the start date.');
  await startDate.fill('2026-12-31');
  await destination.fill('Draft destination');
  await save.click();
  await expect(dialog.getByRole('alert')).toContainText('Trip details may have changed');
  await expect(save).toBeDisabled();
  expect((await plan()).trip.payload.name).toBe('Name from another session');
  await dialog.getByRole('button',{name:'Review current details'}).click();
  await expect(dialog.locator('#trip-details-current-name')).toHaveText('Name from another session');
  await expect(dialog.getByLabel('Planned adults')).toHaveValue('3');
  await expect(startDate).toHaveValue('2026-12-31');
  await expect(endDate).toHaveValue('2027-01-04');
  await expect(destination).toHaveValue('Draft destination');
  await expect(name).toHaveValue('Name from another session');

  let originalRequest;
  await page.route('**/itinerary-api/update_trip',async route=>{
    originalRequest=route.request().postDataJSON();
    const response=await route.fetch();
    expect(response.ok()).toBe(true);
    await route.abort();
  },{times:1});
  await save.click();
  const retry=dialog.getByRole('button',{name:'Retry save'});
  await expect(retry).toBeVisible();
  await expect(destination).toBeDisabled();
  expect((await plan()).trip.payload.destination).toBe('Draft destination');
  const newer=await change('Latest name','Latest destination');
  const retried=page.waitForRequest(request=>request.url().endsWith('/itinerary-api/update_trip'));
  await retry.click();
  expect((await retried).postDataJSON()).toEqual(originalRequest);
  await expect(dialog).toBeHidden();
  await expect(page.locator('#trip-title')).toHaveText('Latest name');
  await expect(page.locator('#trip-destination')).toHaveText('Latest destination');
  await expect(page.getByRole('button',{name:/31 Dec.*4 Jan 2027.*Edit trip dates/})).toBeVisible();
  expect((await plan()).trip.lifecycle_revision).toBe(newer.lifecycleRevision);
  expect((await plan()).items).toEqual(before.items);
});

import { TestBed } from '@angular/core/testing';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { signalStore, withProps } from '@ngrx/signals';
import { withHypermediaResource } from './with-hypermedia-resource';
import { withLinkedHypermediaResource } from './with-linked-hypermedia-resource';
import { provideHateoas } from '../provide';
import { firstValueFrom, timer } from 'rxjs';

type RootModel = {
    apiName: string
    _links: {
        testModel?: { href: string }
    }
};

const initialRootModel: RootModel = {
    apiName: 'test',
    _links: { }
}

type TestModel = {
    name: string,
}

const initialTestModel: TestModel = {
    name: 'initial',
};

const TestStore = signalStore(
    { providedIn: 'root' },
    withHypermediaResource('rootModel', initialRootModel),
    withLinkedHypermediaResource('testModel', initialTestModel, store => store.rootModel, 'testModel')
);

const TestStoreWithPropLinkRoot = signalStore(
    { providedIn: 'root' },
    withProps(() => ({ rootModelProp: signal<RootModel | undefined>(initialRootModel) })),
    withLinkedHypermediaResource('testModel', initialTestModel, store => store.rootModelProp, 'testModel')
);

describe('withLinkedHypermediaResource', () => {

    let store: InstanceType<typeof TestStore>;
    let httpTestingController: HttpTestingController;

    beforeEach(() => {
        TestBed.configureTestingModule({
            providers: [provideHttpClientTesting(), provideHateoas()]
        });
        store = TestBed.inject(TestStore);
        httpTestingController = TestBed.inject(HttpTestingController);
    });

    it('sets correct initial resource state', () => {
        expect(store.testModelState.url()).toBe('');
        expect(store.testModelState.isLoaded()).toBeFalse();
        expect(store.testModelState.isAvailable()).toBeFalse();
        expect(store.testModelState.isLoading()).toBeFalse();
        expect(store.testModel()).toBe(initialTestModel);
    });

    it('has correct resource methods', () => {
        expect(store.reloadTestModel).toBeDefined();
    });

    it('loads the linked resource from a prop-based link root', async () => {
        const storeWithPropLinkRoot = TestBed.inject(TestStoreWithPropLinkRoot);

        storeWithPropLinkRoot.rootModelProp.set({
            apiName: 'loaded model',
            _links: {
                testModel: { href: '/api/test-model-from-prop' }
            }
        });
        await firstValueFrom(timer(0));

        httpTestingController.expectOne('/api/test-model-from-prop').flush({ name: 'from prop link' } satisfies TestModel);
        await firstValueFrom(timer(0));

        expect(storeWithPropLinkRoot.testModel.name()).toBe('from prop link');
        expect(storeWithPropLinkRoot.testModelState.isLoaded()).toBeTrue();
        httpTestingController.verify();
    });

    it('does not request anything when reloaded before a link is available', async () => {
        await store.reloadTestModel();

        httpTestingController.expectNone(() => true);
        expect(store.testModelState.isLoading()).toBeFalse();
    });

    describe('reactive link changes', () => {
        let linkedStore: InstanceType<typeof TestStoreWithPropLinkRoot>;
        const firstHref = '/api/first';
        const secondHref = '/api/second';

        beforeEach(() => {
            linkedStore = TestBed.inject(TestStoreWithPropLinkRoot);
        });

        function select(href: string) {
            linkedStore.rootModelProp.set({ apiName: 'selected', _links: { testModel: { href } } });
            TestBed.tick();
        }

        function expectClearedResource() {
            expect(linkedStore.testModel()).toBe(initialTestModel);
            expect(linkedStore.testModelState()).toEqual({
                url: '', isLoading: false, isLoaded: false, isAvailable: false
            });
        }

        for (const [reason, root] of [
            ['the source is cleared', undefined],
            ['the source loses the link', initialRootModel],
        ] as const) {
            it(`cancels the pending GET when ${reason} and can load the same link again`, () => {
                select(firstHref);
                const pending = httpTestingController.expectOne({ method: 'GET', url: firstHref });

                linkedStore.rootModelProp.set(root);
                TestBed.tick();

                expect(pending.cancelled).toBeTrue();
                expectClearedResource();
                select(firstHref);
                httpTestingController.expectOne(firstHref).flush({ name: 'selected again' });
                expect(linkedStore.testModel()).toEqual({ name: 'selected again' });
                httpTestingController.verify();
            });
        }

        it('ignores a response received after clearing the source but before processing the signal change', () => {
            select(firstHref);
            const pending = httpTestingController.expectOne(firstHref);

            linkedStore.rootModelProp.set(undefined);
            pending.flush({ name: 'obsolete response' });

            expect(linkedStore.testModel()).toBe(initialTestModel);
            TestBed.tick();
            expectClearedResource();
            httpTestingController.verify();
        });

        it('cancels the pending GET when the source selects a different link', () => {
            select(firstHref);
            const pending = httpTestingController.expectOne(firstHref);

            select(secondHref);
            expect(pending.cancelled).toBeTrue();
            httpTestingController.expectOne(secondHref).flush({ name: 'second selection' });
            expect(linkedStore.testModel()).toEqual({ name: 'second selection' });
            httpTestingController.verify();
        });

        it('keeps processing selected links after an HTTP error', () => {
            select(firstHref);
            httpTestingController.expectOne(firstHref).flush(null, { status: 503, statusText: 'Unavailable' });

            expect(linkedStore.testModel()).toBe(initialTestModel);
            expect(linkedStore.testModelState()).toEqual({
                url: firstHref, isLoading: false, isLoaded: false, isAvailable: true
            });

            select(secondHref);
            httpTestingController.expectOne(secondHref).flush({ name: 'second selection' });
            expect(linkedStore.testModel()).toEqual({ name: 'second selection' });

            linkedStore.rootModelProp.set(undefined);
            TestBed.tick();
            expectClearedResource();
            select(firstHref);
            httpTestingController.expectOne(firstHref).flush({ name: 'first selection retried' });
            expect(linkedStore.testModel()).toEqual({ name: 'first selection retried' });
            httpTestingController.verify();
        });

        it('cancels a manual reload when the source is cleared', async () => {
            select(firstHref);
            httpTestingController.expectOne(firstHref).flush({ name: 'first selection' });
            const reload = linkedStore.reloadTestModel();
            const pending = httpTestingController.expectOne(firstHref);

            linkedStore.rootModelProp.set(undefined);
            TestBed.tick();

            expect(pending.cancelled).toBeTrue();
            await reload;
            expectClearedResource();
            httpTestingController.verify();
        });
    });

    it('loads the linked resource after link in root resource is available or has changed', async () => {
        const rootModelFromUrl: RootModel = {
            apiName: 'loaded model',
            _links: {
                testModel: { href: '/api/test-model' }
            }
        };

        const testModelFromLink: TestModel = {
            name: 'from link'
        };

        let loadRootModel = store.loadRootModelFromUrl('/api/root-model');

        httpTestingController.expectOne('/api/root-model').flush(rootModelFromUrl);;
        httpTestingController.verify();
   
        await loadRootModel;
        await firstValueFrom(timer(0));

        expect(store.testModelState.url()).toBe('/api/test-model');
        expect(store.testModelState.isLoaded()).toBeFalse();
        expect(store.testModelState.isLoading()).toBeTrue();
        expect(store.testModelState.isAvailable()).toBeTrue();

        httpTestingController.expectOne('/api/test-model').flush(testModelFromLink);
        httpTestingController.verify();

        await firstValueFrom(timer(0));

        expect(store.testModelState.url()).toBe('/api/test-model');
        expect(store.testModelState.isLoaded()).toBeTrue();
        expect(store.testModelState.isLoading()).toBeFalse();
        expect(store.testModelState.isAvailable()).toBeTrue();

        loadRootModel = store.reloadRootModel();

        httpTestingController.expectOne('/api/root-model').flush({ ...rootModelFromUrl, _links: { testModel: { href: '/api/test-model-changed' } }} satisfies RootModel);;
        httpTestingController.verify();

        await loadRootModel;
        await firstValueFrom(timer(0));

        expect(store.testModelState.url()).toBe('/api/test-model-changed');
        expect(store.testModelState.isLoaded()).toBeTrue();
        expect(store.testModelState.isLoading()).toBeTrue();
        expect(store.testModelState.isAvailable()).toBeTrue();

        httpTestingController.expectOne('/api/test-model-changed');
        httpTestingController.verify();
    });

    it('ignores the response if it is null', async () => {
        const rootModelFromUrl: RootModel = {
            apiName: 'loaded model',
            _links: {
                testModel: { href: '/api/test-model' }
            }
        };

        const loadRootModel = store.loadRootModelFromUrl('/api/root-model');

        httpTestingController.expectOne('/api/root-model').flush(rootModelFromUrl);
        httpTestingController.verify();
   
        await loadRootModel;
        await firstValueFrom(timer(0));

        expect(store.testModelState.url()).toBe('/api/test-model');
        expect(store.testModelState.isLoaded()).toBeFalse();
        expect(store.testModelState.isLoading()).toBeTrue();
        expect(store.testModelState.isAvailable()).toBeTrue();

        httpTestingController.expectOne('/api/test-model').flush(null);
        httpTestingController.verify();

        await firstValueFrom(timer(0));

        expect(store.testModelState.url()).toBeUndefined();
        expect(store.testModelState.isLoaded()).toBeFalse();
        expect(store.testModelState.isLoading()).toBeFalse();
        expect(store.testModelState.isAvailable()).toBeFalse();
    });

    it('does not load the linked resource after root resource has changed but link is same href', async () => {
        const rootModelFromUrl: RootModel = {
            apiName: 'loaded model',
            _links: {
                testModel: { href: '/api/test-model' }
            }
        };

        const testModelFromLink: TestModel = {
            name: 'from link'
        };

        let loadRootModel = store.loadRootModelFromUrl('/api/root-model');

        httpTestingController.expectOne('/api/root-model').flush(rootModelFromUrl);;
        httpTestingController.verify();
   
        await loadRootModel;
        await firstValueFrom(timer(0));

        httpTestingController.expectOne('/api/test-model').flush(testModelFromLink);
        httpTestingController.verify();

        await firstValueFrom(timer(0));

        expect(store.testModelState.url()).toBe('/api/test-model');
        expect(store.testModelState.isLoaded()).toBeTrue();
        expect(store.testModelState.isLoading()).toBeFalse();
        expect(store.testModelState.isAvailable()).toBeTrue();

        loadRootModel = store.reloadRootModel();

        httpTestingController.expectOne('/api/root-model').flush({ ...rootModelFromUrl });;
        httpTestingController.verify();

        await loadRootModel;

        httpTestingController.verify();
    });

    it('cancels the first request if two reloads run in parallel', async () => {
        const rootModelFromUrl: RootModel = {
            apiName: 'loaded model',
            _links: {
                testModel: { href: '/api/test-model' }
            }
        };

        const testModelFromLink: TestModel = {
            name: 'from link'
        };

         const reloadedTestModelFromLink: TestModel = {
            name: 'reloaded from link'
        };

        const loadRootModel = store.loadRootModelFromUrl('/api/root-model');

        httpTestingController.expectOne('/api/root-model').flush(rootModelFromUrl);;
        httpTestingController.verify();
   
        await loadRootModel;
        await firstValueFrom(timer(0));

        httpTestingController.expectOne('/api/test-model').flush(testModelFromLink);
        httpTestingController.verify();

        await firstValueFrom(timer(0));

        let reloadPromise = store.reloadTestModel();
        reloadPromise = store.reloadTestModel();

        // first reload request should have been cancelled
        const requests = httpTestingController.match(req => req.url === '/api/test-model');
        expect(requests[0].cancelled).toBeTrue();

        // flush the second reload response and await completion
        requests[1].flush(reloadedTestModelFromLink);
        await reloadPromise;

        // store should reflect the second reload's response
        expect(store.testModel.name()).toBe('reloaded from link');

        httpTestingController.verify();
    });

    it('resets the resource and rejects when a reload fails', async () => {
        const rootLoad = store.loadRootModelFromUrl('/api/root-model');
        httpTestingController.expectOne('/api/root-model').flush({
            apiName: 'loaded', _links: { testModel: { href: '/api/test-model' } }
        } satisfies RootModel);
        await rootLoad;
        await firstValueFrom(timer(0));
        httpTestingController.expectOne('/api/test-model').flush({ name: 'loaded' } satisfies TestModel);
        await firstValueFrom(timer(0));

        const reloadPromise = store.reloadTestModel();
        httpTestingController.expectOne('/api/test-model').flush('failed', { status: 500, statusText: 'Server Error' });

        await expectAsync(reloadPromise).toBeRejected();
        expect(store.testModel()).toBe(initialTestModel);
        expect(store.testModelState.isLoading()).toBeFalse();
        expect(store.testModelState.isLoaded()).toBeFalse();
    });

    it('resets state when link disappears from root resource after being loaded', async () => {
        const rootModelFromUrl: RootModel = {
            apiName: 'loaded model',
            _links: {
                testModel: { href: '/api/test-model' }
            }
        };

        const testModelFromLink: TestModel = {
            name: 'from link'
        };

        const loadRootModel = store.loadRootModelFromUrl('/api/root-model');

        httpTestingController.expectOne('/api/root-model').flush(rootModelFromUrl);
        httpTestingController.verify();

        await loadRootModel;
        await firstValueFrom(timer(0));

        httpTestingController.expectOne('/api/test-model').flush(testModelFromLink);
        httpTestingController.verify();

        await firstValueFrom(timer(0));

        expect(store.testModelState.isLoaded()).toBeTrue();
        expect(store.testModelState.isAvailable()).toBeTrue();
        expect(store.testModel.name()).toBe('from link');

        // Reload root model without the link
        const reloadRootModel = store.reloadRootModel();

        httpTestingController.expectOne('/api/root-model').flush({ apiName: 'loaded model', _links: {} } satisfies RootModel);
        httpTestingController.verify();

        await reloadRootModel;
        await firstValueFrom(timer(0));

        expect(store.testModelState.isLoaded()).toBeFalse();
        expect(store.testModelState.isAvailable()).toBeFalse();
        expect(store.testModelState.isLoading()).toBeFalse();
        expect(store.testModel()).toBe(initialTestModel);

        httpTestingController.verify();
    });

});

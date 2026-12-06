import { Signal, computed, inject } from "@angular/core";
import { SignalStoreFeature, SignalStoreFeatureResult, StateSignals, patchState, signalStoreFeature, withMethods, withState } from "@ngrx/signals";
import { catchError, EMPTY, filter, finalize, pipe, switchMap, tap } from "rxjs";
import { rxMethod } from '@ngrx/signals/rxjs-interop';
import { isValidHref } from "../util/is-valid-href";
import { RequestService } from "../services/request.service";
import { HateoasService } from "../services/hateoas.service";
import { Resource } from "../models";

export type LinkedHypermediaResourceStateProps = {
    url: string,
    isLoading: boolean,
    isLoaded: boolean,
    isAvailable: boolean
}

export type LinkedHypermediaResourceData<ResourceName extends string, TResource> = {
    [K in `${ResourceName}`]: TResource
};

export type LinkedHypermediaResourceState<ResourceName extends string> = {
    [K in `${ResourceName}State`]: LinkedHypermediaResourceStateProps
};

export type LinkedHypermediaResourceStoreState<ResourceName extends string, TResource> =
    LinkedHypermediaResourceData<ResourceName, TResource>
    & LinkedHypermediaResourceState<ResourceName>;

export type ReloadLinkedHypermediaResourceMethod<ResourceName extends string> = {
    [K in ResourceName as `reload${Capitalize<ResourceName>}`]: () => Promise<void>
};

export function generateReloadLinkedHypermediaResourceMethodName(resourceName: string) {
    return `reload${resourceName.charAt(0).toUpperCase() + resourceName.slice(1)}`;
}

export type LinkedHypermediaResourceMethods<ResourceName extends string> =
    ReloadLinkedHypermediaResourceMethod<ResourceName>;

type StoreForResourceLinkRoot<Input extends SignalStoreFeatureResult> = StateSignals<Input['state']> & Input['props'];

type ResourceLinkRootFn<T extends SignalStoreFeatureResult> = (store: StoreForResourceLinkRoot<T>) => Signal<Resource | undefined>

type LinkedResourceLoadRequest = { href: string | undefined; completion?: { resolve: () => void; reject: (error: unknown) => void } };

function getState(store: unknown, stateKey: string): LinkedHypermediaResourceStateProps {
    return (store as Record<string, Signal<LinkedHypermediaResourceStateProps>>)[stateKey]()
}

function updateData<TResource>(dataKey: string, data: TResource) {
    return () => ({ [dataKey]: data });
}

function updateState(stateKey: string, partialState: Partial<LinkedHypermediaResourceStateProps>) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (state: any) => ({ [stateKey]: { ...state[stateKey], ...partialState } });
}

export function withLinkedHypermediaResource<ResourceName extends string, TResource, Input extends SignalStoreFeatureResult>(
    resourceName: ResourceName,
    initialValue: TResource,
    linkRootFn: ResourceLinkRootFn<Input>,
    linkMetaName: string): SignalStoreFeature<
        Input,
        Input & {
            state: LinkedHypermediaResourceStoreState<ResourceName, TResource>;
            methods: LinkedHypermediaResourceMethods<ResourceName>;
        }
    >;
export function withLinkedHypermediaResource<ResourceName extends string, TResource, Input extends SignalStoreFeatureResult>(
    resourceName: ResourceName,
    initialValue: TResource,
    linkRootFn: ResourceLinkRootFn<Input>,
    linkMetaName: string) {

    const dataKey = `${resourceName}`;
    const stateKey = `${resourceName}State`;
    const reloadMethodName = generateReloadLinkedHypermediaResourceMethodName(resourceName);

    return signalStoreFeature(
        withState({
            [stateKey]: {
                url: '',
                isLoading: false,
                isLoaded: false,
                isAvailable: false
            },
            [dataKey]: initialValue
        }),
        withMethods((store, hateoasService = inject(HateoasService), requestService = inject(RequestService)) => {
            const linkRoot = linkRootFn(store as unknown as StoreForResourceLinkRoot<Input>);
            const linkedRequest = computed<LinkedResourceLoadRequest>(() => {
                const root = linkRoot();
                const href = root === undefined ? undefined : hateoasService.getLink(root, linkMetaName)?.href;
                return { href: isValidHref(href) ? href : undefined };
            });

            // Link changes, clearing the link and explicit reloads all supersede the active GET.
            const load = rxMethod<LinkedResourceLoadRequest>(pipe(
                filter(({ href, completion }) => completion !== undefined || href !== (getState(store, stateKey).url || undefined)),
                switchMap(({ href, completion }) => {
                    if (href === undefined) {
                        patchState(store,
                            updateData(dataKey, initialValue),
                            updateState(stateKey, { url: '', isLoading: false, isLoaded: false, isAvailable: false }));
                        return EMPTY;
                    }

                    patchState(store, updateState(stateKey, { url: href, isLoading: true, isAvailable: true }));
                    return requestService.requestWithObservable<TResource>('GET', href).pipe(
                        tap(response => {
                            // The signal may already have changed before its reactive effect cancels this GET.
                            if (linkedRequest().href !== href) return;
                            if (response.body) {
                                patchState(store,
                                    updateData(dataKey, response.body),
                                    updateState(stateKey, { isLoading: false, isLoaded: true }));
                            } else if (completion) {
                                throw new Error(`Response body is empty for URL: ${href}`);
                            } else {
                                patchState(store, updateState(stateKey, {
                                    isLoading: false, url: undefined, isAvailable: false, isLoaded: false
                                }));
                            }
                        }),
                        catchError(error => {
                            if (linkedRequest().href === href) {
                                patchState(store,
                                    updateData(dataKey, initialValue),
                                    updateState(stateKey, { isLoading: false, isLoaded: false }));
                                completion?.reject(error);
                            }
                            return EMPTY;
                        }),
                        finalize(() => completion?.resolve())
                    );
                })
            ));
            load(linkedRequest);

            const reloadMethod = async (): Promise<void> => {
                const href = linkedRequest().href;
                if (href && getState(store, stateKey).url === href) {
                    return new Promise<void>((resolve, reject) => load({ href, completion: { resolve, reject } }));
                }
            };

            return { [reloadMethodName]: reloadMethod };
        })
    );
}

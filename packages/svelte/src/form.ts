import type { Action } from "svelte/action";
import { mountForm, type LumiClient, type MountFormOptions } from "@lumibase/sdk";

export interface LumiFormParams extends MountFormOptions {
  client: LumiClient<any>;
  /** Id or key of the form. */
  formId: string;
}

/**
 * `<div use:lumiForm={{ client, formId: 'contact' }} />` (#925): a LumiBase
 * form with the honeypot, the human check, error messages and the thank-you
 * text. Actions run in the browser only, so SSR renders an empty element.
 * Style it through the `lumi-form-*` classes.
 */
export const lumiForm: Action<HTMLElement, LumiFormParams> = (node, params) => {
  let current = params;
  const mount = ({ client, formId, ...options }: LumiFormParams) => mountForm(node, client, formId, options);
  let unmount = mount(params);
  return {
    update(next) {
      // A parent that re-renders passes a new object; what was typed must survive that.
      const same = next.client === current.client && next.formId === current.formId;
      current = next;
      if (same) return;
      unmount();
      unmount = mount(next);
    },
    destroy: () => unmount(),
  };
};

/**
 * `@lumibase/astro/form` (#925): a LumiBase form as a custom element, for a
 * client `<script>`:
 *
 * ```astro
 * <lumi-form form-id="contact" cms="https://cms.example.com" site="site_123"></lumi-form>
 * <script>
 *   import { defineLumiForm } from '@lumibase/astro/form';
 *   defineLumiForm();
 * </script>
 * ```
 *
 * Sending an answer needs no token, so the element takes none. It renders
 * when it enters the page and cleans up when it leaves, also across view
 * transitions. Events: `lumi:load`, `lumi:submitted`, `lumi:error`.
 */
import { createLumiClient, mountForm, type MountFormOptions } from "@lumibase/sdk";

export function defineLumiForm(options: Pick<MountFormOptions, "labels"> & { tag?: string; fetcher?: typeof fetch } = {}): void {
  if (typeof customElements === "undefined") return;
  const tag = options.tag ?? "lumi-form";
  if (customElements.get(tag)) return;
  customElements.define(
    tag,
    class extends HTMLElement {
      private unmount = () => {};

      connectedCallback() {
        const [formId, url, siteId] = ["form-id", "cms", "site"].map((name) => this.getAttribute(name));
        if (!formId || !url || !siteId) {
          console.error(`[@lumibase/astro] <${tag}> needs form-id, cms and site.`);
          return;
        }
        const tell = (type: string, detail: unknown) => this.dispatchEvent(new CustomEvent(`lumi:${type}`, { detail, bubbles: true }));
        this.unmount();
        this.unmount = mountForm(this, createLumiClient({ url, siteId, token: "", fetcher: options.fetcher }), formId, {
          labels: options.labels,
          redirect: !this.hasAttribute("no-redirect"),
          onLoad: (form) => tell("load", form),
          onSubmitted: (result) => tell("submitted", result),
          onError: (error) => tell("error", error),
        });
      }

      disconnectedCallback() {
        this.unmount();
        this.unmount = () => {};
      }
    },
  );
}

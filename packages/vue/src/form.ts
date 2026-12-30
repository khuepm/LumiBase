import { defineComponent, h, onBeforeUnmount, onMounted, ref, watch, type PropType } from "vue";
import { mountForm, type FormLabels, type LumiClient, type PublicForm } from "@lumibase/sdk";

import { useLumiClient } from "./context";

/**
 * `<LumiForm form-id="contact" />` (#925): a LumiBase form with the honeypot,
 * the human check, error messages and the thank-you text. Renders in the
 * browser; on the server it is an empty element. Uses the injected client
 * unless you pass one. Style it through the `lumi-form-*` classes.
 */
export const LumiForm = defineComponent({
  name: "LumiForm",
  props: {
    /** Id or key of the form. */
    formId: { type: String, required: true },
    client: { type: Object as PropType<LumiClient<any>>, default: undefined },
    labels: { type: Object as PropType<Partial<FormLabels>>, default: undefined },
    /** Go to the form's redirect address after sending. */
    redirect: { type: Boolean, default: true },
  },
  emits: {
    load: (_form: PublicForm) => true,
    submitted: (_result: { id: string }) => true,
    error: (_error: unknown) => true,
  },
  setup(props, { emit }) {
    const host = ref<HTMLElement | null>(null);
    const client = props.client ?? useLumiClient();
    let unmount = () => {};
    const render = () => {
      unmount();
      if (!host.value) return;
      unmount = mountForm(host.value, client, props.formId, {
        labels: props.labels,
        redirect: props.redirect,
        onLoad: (form) => emit("load", form),
        onSubmitted: (result) => emit("submitted", result),
        onError: (error) => emit("error", error),
      });
    };
    onMounted(render);
    watch(() => props.formId, render);
    onBeforeUnmount(() => unmount());
    return () => h("div", { ref: host });
  },
});

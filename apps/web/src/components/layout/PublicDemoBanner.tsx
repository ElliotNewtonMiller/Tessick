import { useEffect, useState } from "react";
import { api } from "../../api/routes";

/**
 * A public demo (TESSICK_DEMO=public on the server) says so under the header the whole time
 * someone's signed in, as its sign-in page does: everyone shares it, and it starts over nightly.
 * Nothing shows on any other server.
 */
export function PublicDemoBanner() {
  const [isPublicDemo, setIsPublicDemo] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch(api.instance)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!cancelled && data?.demo?.public === true) setIsPublicDemo(true);
      })
      // Only a reminder: without it the app works as before.
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  if (!isPublicDemo) return null;
  return (
    <div
      role="note"
      style={{
        padding: "4px 16px",
        borderBottom: "1px solid #92400e",
        backgroundColor: "rgba(120, 53, 15, 0.55)",
        color: "#fde68a",
        fontSize: "11px",
        lineHeight: 1.5,
      }}
    >
      <strong>Public demo.</strong> Everyone signed in shares it, so others see what you change, and it starts over every night. Don't enter anything private.
    </div>
  );
}

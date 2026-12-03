import type { Metadata } from "next";
import Link from "next/link";
import * as React from "react";

import { BETA_DISCLOSURE, SUPPORT } from "@/components/landing/content";
import { SUPPORT_EMAIL, supportMailto } from "@/utils/support";

export const metadata: Metadata = {
  title: "Support · V3ST",
  description:
    "Get help with the V3ST beta: write to support, or find quick answers about setup, test money and your account.",
  robots: { index: false, follow: false },
};

const emailHref = supportMailto("V3ST support");

export default function SupportPage() {
  return (
    <article className="legal-page support-page">
      <h1>How can we help?</h1>
      <p>{SUPPORT.intro}</p>
      <p>{BETA_DISCLOSURE}</p>

      <a className="support-email" href={emailHref}>
        <strong>Email support</strong>
        <span>{SUPPORT_EMAIL}</span>
      </a>
      <p>{SUPPORT.tip}</p>

      <section id="faqs" className="support-section" aria-labelledby="support-faqs-title">
        <h2 id="support-faqs-title" className="type-h2">FAQs</h2>
        {SUPPORT.groups.map(({ id, title, intro, items, link }) => (
          <section key={id} className="support-group" aria-labelledby={id}>
            <h3 id={id} className="type-app-heading">{title}</h3>
            {intro && <p>{intro}</p>}
            <ul className="faq-list">
              {items.map(({ question, answer }) => (
                <li key={question}>
                  <details className="faq-item">
                    <summary className="faq-question">{question}</summary>
                    <p className="faq-answer">{answer}</p>
                  </details>
                </li>
              ))}
            </ul>
            {link && <Link className="support-link" href={link.href}>{link.label}</Link>}
          </section>
        ))}
      </section>

      <section className="support-section" aria-labelledby="support-contact-title">
        <h2 id="support-contact-title" className="type-h2">Still need help?</h2>
        <p>Email us at <a className="support-link" href={emailHref}>{SUPPORT_EMAIL}</a>.</p>
      </section>
    </article>
  );
}

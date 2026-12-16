---
title: "FTAV Q&A: Srikanth Jagabathula"
url: "https://www.ft.com/content/ba4eeacc-8b6f-4acc-b3ac-3f2764d3cec7"
published: "2025-09-22T06:53:47.629Z"
modified: "2025-09-22T06:53:47.629Z"
feed: "alphaville"
rss_title: "FTAV Q&A: Srikanth Jagabathula"
rss_pub_date: "2025-09-22T06:53:47.629Z"
barrier: null
word_count: "1452"
paragraphs: 37
fetched_at: "2026-12-16T02:29:19.490Z"
sections: ["alphaville"]
source: "listing"
---

# FTAV Q&A: Srikanth Jagabathula

*[ft.com](https://www.ft.com/content/ba4eeacc-8b6f-4acc-b3ac-3f2764d3cec7) · Published 2025-09-22T06:53:47.629Z · 1452 words*

![image](https://images.ft.com/v3/image/raw/ftcms%3Ae81e06c2-1994-4583-a5f7-b1795f5840b4?source=next-article&fit=scale-down&quality=highest&width=700&dpr=1)

![image](https://images.ft.com/v3/image/raw/https%3A%2F%2Fd1e00ek4ebabms.cloudfront.net%2Fproduction%2F79ae6965-bae6-4132-988a-19f302041a9b.png?source=next-article&fit=scale-down&quality=highest&width=700&dpr=1)
*© Shetty, P et al, 2025*

Bryce Elder

NYU Stern School of Business professor Srikanth Jagabathula is co-author of Advanced Financial Reasoning at Scale: A Comprehensive Evaluation of Large Language Models on CFA Level III — reputedly the first paper to show that general-purpose AI models can pass the finance industry’s toughest exam.

The study and a site showing its findings were produced in association with Goodfin, an AI-assisted wealth management platform.

Srikanth, can you talk me through the hypothesis you were looking to test?

Large language models have shown immense capabilities across a wide range of domains, and their capabilities have improved by leaps and bounds over the last several years. So we started by thinking about the capabilities of LLMs in specialised, high-stakes domains. Finance, like any specialised domain, has a lot of concepts that are very particular to the topic — particular terminology that is very particular to the domain.

So when we take a large language model that is trained across a wide variety of data sources, the question is whether we can say that these models have the capabilities to work well out of the box. That was the key question we wanted to answer. It was a valuable opportunity to create a benchmark, evaluate the LLMs, and understand how far their capabilities have reached.

A good benchmark needs to have certain characteristics or qualities. It needs to be representative of the skill set that’s needed in that particular domain. It needs to be widely regarded as the right benchmark by people in the community. So if you show good performance on the benchmark, people should believe that it actually translates to real-world performance. For financial advising, CFA is the gold standard.

And, in a nutshell, what did you find?

Our key finding is that the state-of-the-art frontier LLMs are able to clear the passing grade on the CFA Level III mock test. And this is the first time, to the best of our knowledge, this is being reported. Previous research — conducted maybe two years ago — showed that frontier LLMs at that point in time were able to clear CFA levels I and II, but failed Level III. What we find now is that their capabilities have increased vastly.

Was it a matter of feeding in the raw questions and getting the models to produce answers, or was it a more nuanced approach than that?

Yes, there is nuance to this. There are two types of questions asked on this exam, multiple-choice questions and essay questions. For multiple-choice, we feed in mock-test questions and ask the LLM to pick one of the options. Evaluating this is reasonably straightforward because we also have the answer key.

But there are also essay questions, where there’s a vignette and some questions based on the information that’s provided. This answer needs to be evaluated appropriately. It’s not a simple matter of checking whether it matches the exact answer word-for-word in the answer key or not.

This is a challenge that exists in other benchmarking studies, and one of the approaches that has emerged is what’s known as LLM as a judge. What we typically do is take a very powerful model and give it the produced essay, along with the real answer and all relevant context. We then ask the model to grade the essay as if it were a grader.

This is what most people do, but we didn’t stop there. There could be some ingrained biases in the grading, so we also went through the process of hiring certified CFA Level III graders, and asked them also to grade all the answers. We then computed the overall grade using both approaches.

Did the LLMs typically grade higher or lower than the humans?

We found that on the same questions, the LLM grader was stricter overall. On average, they were assigning fewer points than the humans.

That goes against what a lot of us have experienced when using LLMs, which is that they often seem to flatter the user and give positive feedback no matter what. Was it a surprising result to you?

It was surprising. What you mentioned has been observed in some existing literature as well. But that’s not what we found.

Another nuance here is that for LLMs, the way you prompt them significantly determines the quality of the answer that you get. So we evaluate the different types of prompting techniques, and we find that the chain-of-thought prompting technique performs the best.

Can you explain in layman’s terms a chain-of-thought prompt?

Sure. In regular prompting, you typically pose the question, give whatever context it needs to the LLM and ask for an answer. In chain-of-thought prompting, you ask the LLM to explain the reasoning and show its thinking before it provides an answer.

It’s been found in the literature that asking an LLM to show its work and reasoning ends up improving the performance and giving a better answer.

Looking at the results, all the models that you tested seemed to do fairly well. Does that suggest some degree of commoditisation?

One of the key findings we have is that, on the multiple-choice questions, we see a larger degree of clustering among the models. But on the essay questions, there is much more of a separation across the models, with the reasoning models performing much better than the non-reasoning versions, and the frontier models performing much better than the open-source ones.

Our evidence supports the claim that performance seems to be converging for certain tasks, but for harder tasks, the bigger models still seem to be distinguishing themselves from the crowd.

Is there a way to know, or at least detect, whether a specific LLM has been trained on that specific set of mock questions?

Great question. One of the reasons we chose the CFA exams is to avoid what’s called data leakage, meaning when the test task is already observed by the model in the training process. One cannot definitely rule it out, ever. But because a lot of these questions tend to be behind the paywall, the LLMs may not have seen them during the training process.

Much of your previous research is on retail and supply chains, and you’re coming to finance as a bit of an outsider. Do you think that financial services roles are particularly vulnerable to smart automation?

I see these models complementing existing talent. We conducted a much smaller-scale study on how an LLM would interact with humans in offering financial advice. I want to be careful about generalising too much from it, but usually what we found was that the LLMs were very good at giving precise answers, but they were also missing a lot of context that was not explicitly stated to them, and there were some issues in terms of trust from the end user and how they perceive these LLMs.

So as they stand right now, it’s not clear. We don’t have evidence at this point to definitively say what they can automate, but there is a lot of evidence to suggest that they can significantly complement the existing workforce.

A big worry, I think, isn’t just the quality of output. It’s that generating advice by LLM absolves the company of human accountability.

So, I’m the academic director of an undergraduate programme here at NYU Stern, and in that role I do think about what kind of impact AI will have on future hiring, particularly entry-level jobs, because that’s what we are preparing our undergraduates for. What I can say is that there still seems to be a high degree of uncertainty as to which direction things will take.

Are your students optimistic or pessimistic about where AI is taking society?

If I can generalise, what I’m seeing is a little bit of a mix. There is definitely a degree of optimism because using these technologies can be extremely empowering. And they suddenly feel like they can do things that they probably could not before. Vibe coding, for example, that’s something that’s really empowering. And, more so than pessimism, I would say there’s a little bit of anxiety, mainly coming from the uncertainty of how things might look like going forward.

Do you let your students use ChatGPT to write their assignments?

As a university, at this point, there’s no policy to prevent them from using any AI tools. Individual faculties take different approaches.

Further reading:
— Good news: ChatGPT would probably fail a CFA exam (FTAV, March 2023)

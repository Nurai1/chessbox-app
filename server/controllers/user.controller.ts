import bcrypt from 'bcryptjs';
import { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import nodemailer from 'nodemailer';

import dayjs from 'dayjs';
import {
  ACTIONS,
  NODEMAILER_TRANSPORT_CONFIG,
  RESOURCES,
  ROLES,
  SMTP_USER_OFFICIAL_MAIL,
} from '../constants';
import { User } from '../models/index';
import ac from '../roles';
import { IUser } from '../types/index';
import { getUTCFormattedDate } from '../utils/datetime';
import {
  CreateUserParser,
  ConfirmEmailParser,
  emailParser,
  passwordParser,
  UpdateProfileParser,
} from '../utils/validation';

const transporter = nodemailer.createTransport(NODEMAILER_TRANSPORT_CONFIG);
const { CLIENT_URL } = process.env;

async function hashPassword(password: string) {
  return bcrypt.hash(password, 10);
}

async function validatePassword(plainPassword: string, hashedPassword: string) {
  return bcrypt.compare(plainPassword, hashedPassword);
}

export const changePassword = async (req: Request, res: Response) => {
  const { email, passwordResetCode, newPassword } = req.body;

  const user = await User.findOne({ email });
  if (!user)
    return res.status(404).send({ error: "User wasn't found by email" });

  if (user.oneTimeCode === null) {
    return res
      .status(400)
      .send({ error: 'Password Reset Link was timed out.' });
  }

  if (user.oneTimeCode !== passwordResetCode) {
    return res
      .status(400)
      .send({ error: 'Password Reset Code does not match.' });
  }

  const newHashedPassword = await hashPassword(newPassword);
  await User.findOneAndUpdate(
    { email },
    { hashedPassword: newHashedPassword },
    { new: true }
  );

  res.sendStatus(200);
};

export const forgotPassword = async (req: Request, res: Response) => {
  const { email } = req.body;

  const passwordResetCode = Math.floor(Math.random() * 9000 + 1000);

  const user = await User.findOneAndUpdate(
    { email },
    { oneTimeCode: passwordResetCode },
    { new: true }
  );
  if (!user)
    return res.status(404).send({ error: "User wasn't found by email" });

  const resetLink = `${CLIENT_URL}/?email=${encodeURIComponent(
    email
  )}&passwordResetCode=${passwordResetCode}#/change-password`;

  const mailOptions = {
    from: SMTP_USER_OFFICIAL_MAIL,
    to: email,
    subject: 'Chessboxing Fit Online. Password Reset',
    text: `Follow this link to reset your password: \n${resetLink}`,
    html: `<p>Follow this link to reset your password:</p><p><a href="${resetLink}">${resetLink}</a></p>`,
  };

  try {
    await transporter.sendMail(mailOptions);
  } catch (err) {
    console.error(err);
    return res.status(500).send({ error: 'Email service has not sent email.' });
  }

  setTimeout(async () => {
    await User.findOneAndUpdate(
      { email },
      { oneTimeCode: null },
      { new: true }
    );
  }, 600000);

  res.sendStatus(200);
};

export const signup = async (req: Request, res: Response) => {
  const userValidRes = CreateUserParser.safeParse(req.body);

  if (!userValidRes.success) {
    return res.status(400).send({
      error: 'Validation Error. Some fields do not match requirements.',
      issues: userValidRes.error.issues,
    });
  }

  const { password, ...userData } = userValidRes.data;
  const hashedPassword = await hashPassword(password);
  const confirmationCode = Math.floor(Math.random() * 9000 + 1000);

  const newUser = new User({
    ...userData,
    role: 'participant',
    fullName: `${userData.firstName} ${userData.lastName}`,
    hashedPassword,
    oneTimeCode: confirmationCode,
    ratingNumber: 1000,
    emailConfirmed: false,
  });

  try {
    await newUser.save();
  } catch (err: any) {
    if (err.code === 11000) {
      return res
        .status(409)
        .send({ error: 'An account with this email already exists.' });
    }
    throw err;
  }

  const confirmationLink = `${CLIENT_URL}/?email=${encodeURIComponent(
    userData.email
  )}&confirmationCode=${confirmationCode}#/email-confirmation`;

  const mailOptions = {
    from: SMTP_USER_OFFICIAL_MAIL,
    to: userData.email,
    subject: 'Chessboxing Fit Online. Confirm your email.',
    text: `Follow this link to confirm your email: \n${confirmationLink}`,
    html: `<p>Follow this link to confirm your email:</p><p><a href="${confirmationLink}">${confirmationLink}</a></p>`,
  };

  try {
    await transporter.sendMail(mailOptions);
  } catch (err) {
    console.error(err);
    return res.status(500).send({ error: 'Email service has not sent email.' });
  }

  // no need to delete user after 10 minutes, let this email with confirmation hold at email
  // setTimeout(async () => {
  //   const user = await User.findOne({ email: userData.email });
  //   if (user?.emailConfirmed) {
  //     await User.findOneAndUpdate(
  //       { email: userData.email },
  //       { oneTimeCode: null }
  //     );
  //   } else {
  //     await User.findOneAndDelete({ email: userData.email });
  //   }
  // }, 600000);

  res.send({ email: newUser.email, emailConfirmed: false });
};

export const confirmEmail = async (req: Request, res: Response) => {
  const parsed = ConfirmEmailParser.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).send({ error: 'Confirmation link is not valid.' });
  }
  const { email, confirmationCode } = parsed.data;

  const user = await User.findOne({ email });

  if (!user)
    return res
      .status(400)
      .send({ error: 'User with the email does not exist.' });

  // Confirmation is independent of login and safe to repeat on another device.
  if (user.emailConfirmed) {
    return res.send({ emailConfirmed: true });
  }

  if (user.oneTimeCode !== confirmationCode) {
    return res.status(400).send({ error: 'Confirmation Code does not match.' });
  }

  user.emailConfirmed = true;
  user.oneTimeCode = null;
  await user.save();

  return res.send({ emailConfirmed: true });
};

export const login = async (req: Request, res: Response) => {
  const { email, password } = req.body;

  const user = await User.findOne({ email });
  if (!user)
    return res
      .status(400)
      .send({ error: 'User with the email does not exist.' });

  const validPassword = await validatePassword(password, user.hashedPassword);
  if (!validPassword)
    return res.status(400).send({ error: 'Password is not correct' });

  if (user.emailConfirmed === false) {
    return res.status(403).send({
      error: 'Please confirm your email before signing in.',
    });
  }

  const accessToken = jwt.sign(
    { userId: user._id, hashedPassword: user.hashedPassword },
    process.env.JWT_SECRET_KEY || '',
    {
      expiresIn: '7d',
    }
  );

  res.status(200).json({
    accessToken,
    data: user,
  });
};

export const getCurrentUser = async (req: Request, res: Response) => {
  const accessToken = req.headers['x-access-token'];

  const { userId } = jwt.decode(accessToken as string) as jwt.JwtPayload;

  const user = await User.findById(userId);
  if (!user)
    return res
      .status(404)
      .send({ error: "User saved in token doesn't exist anymore." });

  res.send(user);
};

export const grantAccess =
  (action: keyof typeof ACTIONS, resource: keyof typeof RESOURCES) =>
  async (_: Request, res: Response, next: NextFunction) => {
    try {
      const user = res.locals.loggedInUser;

      const permission = ac.can(user?.role)[action](resource);

      if (!permission.granted) {
        return res.status(403).json({
          error: "You don't have enough permission to perform this action",
        });
      }

      next();
    } catch (err: any) {
      next(err);
    }
  };

export const allowIfLoggedin = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const user = res.locals.loggedInUser;
    const accessToken = req.headers['x-access-token'];

    if (!user)
      return res.status(401).json({
        error: 'You need to be logged in to access this route',
      });

    const { hashedPassword } = jwt.decode(
      accessToken as string
    ) as jwt.JwtPayload;

    if (user.hashedPassword !== hashedPassword) {
      return res.status(401).json({
        error: 'You password is old. Please, login again.',
      });
    }

    next();
  } catch (error) {
    next(error);
  }
};

export const getAllJudges = async (req: Request, res: Response) => {
  const judges = await User.find({ role: ROLES.JUDGE });

  res.send(judges);
};

export const getUsers = async (
  req: Request<
    any,
    {
      offset?: string;
      limit?: string;
      search?: string;
      ageFrom?: string;
      ageTo?: string;
      weightFrom?: string;
      weightTo?: string;
      withWomen?: string;
      withMen?: string;
      role?: string;
    }
  >,
  res: Response
) => {
  const {
    offset,
    limit,
    search,
    ageFrom,
    ageTo,
    weightFrom,
    weightTo,
    withWomen,
    withMen,
    role,
  } = req.query;

  const getGenderFilter = () => {
    if (withWomen === 'true' && withMen === 'true') {
      return null;
    }
    if (withWomen === 'true') {
      return { gender: 'woman' };
    }
    if (withMen === 'true') {
      return { gender: 'man' };
    }
    if (withWomen === 'false') {
      return { gender: 'man' };
    }
    if (withMen === 'false') {
      return { gender: 'woman' };
    }
    return null;
  };
  const currentYear = dayjs().year();
  const currentYearDate = dayjs(0).set('year', currentYear);

  const ageFromDate = getUTCFormattedDate(
    currentYearDate.subtract(Number(ageFrom), 'year')
  );
  const ageToDate = getUTCFormattedDate(
    currentYearDate.subtract(Number(ageTo), 'year')
  );

  const allFilters = [
    { emailConfirmed: { $ne: false } },
    ageTo && {
      birthDate: { $gte: new Date(ageToDate) },
    },
    ageFrom && {
      birthDate: { $lte: new Date(ageFromDate) },
    },
    weightTo && {
      weight: { $lte: Number(weightTo) },
    },
    weightFrom && {
      weight: { $gte: Number(weightFrom) },
    },
    role && {
      role,
    },
    getGenderFilter(),
    search && {
      $or: [
        { 'chessPlatform.username': { $regex: search } },
        { fullName: { $regex: search } },
      ],
    },
  ].filter((val) => !!val) as Record<string, any>[];

  const filter =
    allFilters.length > 0
      ? {
          $and: allFilters,
        }
      : {};

  let usersQuery = User.find(filter);
  const usersCount = await User.count(filter);

  const lim = Number(limit);
  const skip = Number(offset);

  if ((limit && Number.isNaN(lim)) || (offset && Number.isNaN(skip))) {
    res.status(400).send({
      error: {
        type: 'Validation error',
        message: 'Users query data for limit or offset are incorrect.',
      },
    });
    return;
  }

  usersQuery = usersQuery.limit(lim).skip(skip);

  const users = await usersQuery.sort({ ratingNumber: 'descending' });

  res.send({ items: users, total: usersCount });
};

export const getUser = async (req: Request, res: Response) => {
  const { id } = req.params;
  const user = await User.findOne({ _id: id });

  if (!user) return res.status(404).send({ error: "User wasn't found" });

  res.send(user);
};

export const createUser = async (
  req: Request<any, any, { user: IUser; password: string }>,
  res: Response
) => {
  if (!req.body) return res.sendStatus(400);

  const hashedPassword = await hashPassword(req.body.password);

  const newUser = {
    ...req.body.user,
    hashedPassword,
  };
  const user = new User(newUser);

  await user.save();

  res.send(user);
};

export const deleteUser = async (req: Request, res: Response) => {
  const { id } = req.params;

  const user = await User.findByIdAndDelete(id);

  if (!user) return res.status(404).send({ error: "User wasn't found" });

  res.send(user);
};

export const updateCurrentUser = async (req: Request, res: Response) => {
  const parsed = UpdateProfileParser.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).send({ error: 'Invalid profile data.' });
  }
  const result = parsed.data;
  const currentUser = res.locals.loggedInUser as IUser;

  const updatedUser = await User.findOneAndUpdate(
    { _id: currentUser._id },
    {
      $set: {
        ...result,
        fullName: `${result.firstName ?? currentUser.firstName} ${
          result.lastName ?? currentUser.lastName
        }`,
      },
    },
    {
      new: true,
    }
  );

  if (!updatedUser) return res.status(404).send({ error: "User wasn't found" });

  res.send(updatedUser);
};

export const updateUser = async (req: Request, res: Response) => {
  if (!req.body) return res.sendStatus(400);
  const result = req.body;

  if (req.body.password) {
    const passwordValidRes = passwordParser.safeParse(req.body.password);

    if (!passwordValidRes.success) {
      res.status(400).send({
        error: 'Password does not match requirements.',
      });
    }
  }

  if (req.body.email) {
    const emailValidRes = emailParser.safeParse(req.body.email);

    if (!emailValidRes.success) {
      res.status(400).send({
        error: 'Email does not match requirements.',
      });
    }
  }

  const user = await User.findOneAndUpdate({ _id: result._id }, result, {
    new: true,
  });

  if (!user) return res.status(404).send({ error: "User wasn't found" });

  res.send(user);
};
